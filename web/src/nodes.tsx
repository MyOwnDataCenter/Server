// Nodes: other MODC installs joined to this one (omarchyd/cluster.mjs), the first step to high
// availability. Settings › Nodes on the main adds and removes them; on a node it shows its main.
// Setup asks once, on a computer that's on its own, when it finds another MODC on the network.
import {useEffect, useState, type FormEvent} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from './api'
import {useUser} from './data'
import {isOwner} from './isOwner'
import {Icon} from './icons'
import {Field, Group, Row, Sheet, SheetHeader, haptic, useConfirm, useToast} from './ui'

export type Found = {id: string; name: string; role: 'main' | 'solo'; address: string; port: number}
export type Node = {id: string; name: string; addresses: string[]; port: number; joinedAt: number; version: string; lastSeen: number | null; seenAgoMs: number | null; online: boolean}
export type ClusterStatus = {
	id: string
	name: string
	role: 'solo' | 'main' | 'node'
	asked?: boolean
	nodes?: Node[]
	invites?: {code: string; expiresAt: number; leftMs: number}[]
	main?: {id?: string; name: string; host: string; port: number; online: boolean; lastSeen?: number | null; seenAgoMs?: number | null; error?: string | null} | null
}

export const mainUrl = (m: {host: string; port: number}) => `https://${m.host}${m.port === 443 ? '' : `:${m.port}`}/`

/** "just now", "3 min ago", "2 h ago", "4 days ago", from how long ago the server says it was. */
export function seenAgo(agoMs: number | null | undefined) {
	if (agoMs == null) return 'never'
	const s = Math.max(0, Math.round(agoMs / 1000))
	if (s < 60) return 'just now'
	if (s < 3600) return `${Math.round(s / 60)} min ago`
	if (s < 86400) return `${Math.round(s / 3600)} h ago`
	const d = Math.round(s / 86400)
	return `${d} day${d === 1 ? '' : 's'} ago`
}

export function useClusterStatus(enabled = true, everyMs = 5000) {
	return useQuery({queryKey: ['cluster.status'], queryFn: () => query<ClusterStatus>('cluster.status'), enabled, retry: false, refetchInterval: everyMs})
}

export function NodesPage({onBack}: {onBack?: () => void}) {
	const status = useClusterStatus()
	const s = status.data
	return (
		<div className="stagger">
			<div className="page-head" style={{margin: '6px 0 14px'}}>
				{onBack && (
					<button className="round-btn" aria-label="Back" onClick={onBack}>
						<Icon name="back" size={20} />
					</button>
				)}
				<h1 className="title" style={{flex: 1}}>
					Nodes
				</h1>
			</div>
			{!s ? (
				<div className="glass group">
					<div className="row static">{status.isError ? <span className="muted">{(status.error as Error).message}</span> : <span className="spinner" />}</div>
				</div>
			) : s.role === 'node' ? (
				<NodeOf status={s} />
			) : (
				<MainNodes status={s} />
			)}
		</div>
	)
}

function MainNodes({status}: {status: ClusterStatus}) {
	const qc = useQueryClient()
	const confirm = useConfirm()
	const toast = useToast()
	const [error, setError] = useState<string | null>(null)
	const [joining, setJoining] = useState(false)
	const nodes = status.nodes ?? []
	const invite = status.invites?.at(-1) ?? null
	const refresh = () => qc.invalidateQueries({queryKey: ['cluster.status']})
	const add = async () => {
		setError(null)
		try {
			await mutate('cluster.invite')
			haptic(8)
			await refresh()
		} catch (e) {
			setError((e as Error).message)
		}
	}
	const remove = async (n: Node) => {
		if (!(await confirm({title: `Remove ${n.name}?`, body: `${n.name} stops being a node of this server. Nothing on it is deleted; it goes back to being on its own.`, confirm: 'Remove', danger: true}))) return
		try {
			await mutate('cluster.forget', {id: n.id})
			toast(`${n.name} removed`)
			await refresh()
		} catch (e) {
			setError((e as Error).message)
		}
	}
	return (
		<>
			<div className="glass empty bk-hero">
				<span className="big">
					<Icon name="server" size={30} />
				</span>
				<b>Other MODC computers, working as one</b>
				<p className="muted" style={{margin: 0, fontSize: 14.5, lineHeight: 1.45}}>
					Install My Own Data Center on another computer and join it here as a node. This server stays the main. Nodes are the first step to one taking over if the main goes down.
				</p>
			</div>
			<Group title={nodes.length ? `Nodes of ${status.name}` : 'Nodes'}>
				{nodes.map((n) => (
					<Row
						key={n.id}
						icon="server"
						color={n.online ? 'var(--green)' : 'var(--muted)'}
						label={n.name}
						sub={`${n.online ? 'Online' : `Last seen ${seenAgo(n.seenAgoMs)}`}${n.addresses[0] ? ` · ${n.addresses[0]}` : ''}${n.version ? ` · ${n.version}` : ''}`}
						trailing={
							<button className="btn small" onClick={() => remove(n)}>
								Remove
							</button>
						}
					/>
				))}
				{!nodes.length && <Row icon="info" color="var(--muted)" label="No nodes yet" sub="Add one below" />}
				<Row icon="plus" label="Add a node" sub="Shows a code to type on the other computer" onClick={add} />
			</Group>
			{invite && (
				<div className="glass group" role="status" style={{padding: 16, marginTop: 12}}>
					<p className="muted" style={{margin: '0 0 8px'}}>
						On the other computer, during setup or in Settings › Nodes › Make this computer a node, choose <b>{status.name}</b> and type:
					</p>
					<div className="mono" style={{fontSize: 34, fontWeight: 700, letterSpacing: 3, textAlign: 'center', margin: '6px 0'}} aria-label={`Join code ${invite.code.split('').join(' ')}`}>
						{invite.code}
					</div>
					<p className="muted" style={{margin: 0, fontSize: 13.5}}>
						It works once, for the next {Math.max(1, Math.round(invite.leftMs / 60_000))} min. It never leaves this screen: the two computers only prove to each other that they both know it.
					</p>
					<button className="btn block" style={{marginTop: 12}} onClick={() => mutate('cluster.cancelInvites').then(refresh)}>
						Stop adding
					</button>
				</div>
			)}
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			{!nodes.length && (
				<Group title="Or join a main">
					{joining ? (
						<div style={{padding: 12}}>
							<JoinForm onJoined={refresh} />
						</div>
					) : (
						<Row icon="link" label="Make this computer a node" sub="Of another MODC on your network" onClick={() => setJoining(true)} />
					)}
				</Group>
			)}
		</>
	)
}

function NodeOf({status}: {status: ClusterStatus}) {
	const qc = useQueryClient()
	const confirm = useConfirm()
	const [error, setError] = useState<string | null>(null)
	const m = status.main
	if (!m) return null
	const leave = async () => {
		if (!(await confirm({title: `Leave ${m.name}?`, body: `This computer stops being a node of ${m.name} and goes back to being on its own. Nothing on either computer is deleted.`, confirm: 'Leave', danger: true}))) return
		try {
			await mutate('cluster.leave')
			await qc.invalidateQueries({queryKey: ['cluster.status']})
		} catch (e) {
			setError((e as Error).message)
		}
	}
	return (
		<>
			<Group title="This computer">
				<Row icon="server" color={m.online ? 'var(--green)' : 'var(--orange, #f59e0b)'} label={`A node of ${m.name}`} sub={m.online ? 'The main is online' : `The main isn’t answering${m.seenAgoMs != null ? ` (last answered ${seenAgo(m.seenAgoMs)})` : ''}`} />
				<Row icon="open" label={`Open ${m.name}’s dashboard`} sub={mainUrl(m).replace(/\/$/, '')} href={mainUrl(m)} />
				{status.role === 'node' && <Row icon="signout" color="var(--red)" label={`Leave ${m.name}`} onClick={leave} />}
			</Group>
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
		</>
	)
}

/** Find a main on the network (or type its address), then its join code. */
export function JoinForm({onJoined, found: given}: {onJoined: () => void; found?: Found[]}) {
	const toast = useToast()
	const [found, setFound] = useState<Found[] | null>(given ?? null)
	const [looking, setLooking] = useState(false)
	const [lookError, setLookError] = useState<string | null>(null)
	const [address, setAddress] = useState(given?.[0] ? `${given[0].address}:${given[0].port}` : '')
	const [code, setCode] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const look = async () => {
		setLooking(true)
		setLookError(null)
		try {
			const r = await mutate<{found: Found[]; error?: string}>('cluster.discover')
			setFound(r.found)
			if (r.error) setLookError(r.error)
			if (r.found[0] && !address) setAddress(`${r.found[0].address}:${r.found[0].port}`)
		} catch (e) {
			setLookError((e as Error).message)
		} finally {
			setLooking(false)
		}
	}
	useEffect(() => {
		if (!given) void look()
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [])
	const go = async (e: FormEvent) => {
		e.preventDefault()
		setBusy(true)
		setError(null)
		try {
			const r = await mutate<ClusterStatus>('cluster.join', {address: address.trim(), code})
			haptic([10, 30, 10])
			toast(`This computer is now a node of ${r.main?.name ?? 'the main'}`)
			onJoined()
		} catch (err) {
			setError((err as Error).message)
		} finally {
			setBusy(false)
		}
	}
	return (
		<form onSubmit={go}>
			{found && found.length > 0 && (
				<div className="glass group" style={{marginBottom: 12}}>
					{found.map((f) => {
						const at = `${f.address}:${f.port}`
						return (
							<Row key={f.id} icon={address === at ? 'checked' : 'unchecked'} label={f.name} sub={`${f.address}${f.role === 'main' ? ' · has nodes' : ''}`} onClick={() => setAddress(at)} />
						)
					})}
				</div>
			)}
			{looking && (
				<p className="muted" role="status">
					<span className="spinner" /> Looking on your network…
				</p>
			)}
			{!looking && found && !found.length && (
				<p className="muted">
					No other MODC found on this network.{' '}
					<button type="button" className="link" onClick={look}>
						Look again
					</button>
				</p>
			)}
			{lookError && <p className="muted">{lookError}</p>}
			<Field id="node-main" label="The main" hint="Picked above, or its address, like 192.168.1.20 or main.lan" value={address} onChange={(e) => setAddress(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} required />
			<Field id="node-code" label="Join code" hint="On the main: Settings › Nodes › Add a node" placeholder="ABCD-2345" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} autoCapitalize="characters" autoCorrect="off" autoComplete="off" spellCheck={false} required />
			{error && (
				<p className="error" role="alert">
					{error}
				</p>
			)}
			<button className="btn primary block" disabled={busy || !address.trim() || code.replace(/[^A-Za-z0-9]/g, '').length !== 8}>
				{busy ? 'Joining…' : 'Join as a node'}
			</button>
		</form>
	)
}

/** Asked once, on a computer that's on its own, when another MODC is on the network. */
export function NodePrompt({ready}: {ready: boolean}) {
	const qc = useQueryClient()
	const owner = isOwner(useUser().data)
	const status = useQuery({queryKey: ['cluster.status'], queryFn: () => query<ClusterStatus>('cluster.status'), enabled: ready && owner, retry: false, staleTime: 60_000})
	const s = status.data
	const unasked = ready && owner && s?.role === 'solo' && s.asked === false
	const [found, setFound] = useState<Found[] | null>(null)
	const [open, setOpen] = useState(false)
	useEffect(() => {
		if (!unasked || found) return
		// Looking takes a few seconds; once a visit is enough.
		try {
			if (sessionStorage.getItem('modc:node-looked')) return
			sessionStorage.setItem('modc:node-looked', '1')
		} catch {}
		let cancelled = false
		mutate<{found: Found[]}>('cluster.discover')
			.then((r) => {
				if (cancelled) return
				setFound(r.found)
				if (r.found.length) setOpen(true)
				// Nothing else on the network: this one is the first, so it isn't asked again. A computer
				// installed later is the one that asks; joining is still in Settings › Nodes any time.
				else void mutate('cluster.setAsked').catch(() => {})
			})
			.catch(() => {})
		return () => {
			cancelled = true
		}
	}, [unasked, found])
	if (!open || !found?.length) return null
	const no = async () => {
		setOpen(false)
		await mutate('cluster.setAsked').catch(() => {})
		await qc.invalidateQueries({queryKey: ['cluster.status']})
	}
	const names = found.map((f) => f.name)
	// Closing without choosing asks again on a later visit.
	return (
		<Sheet open onClose={() => setOpen(false)} label="Join another MODC">
			<SheetHeader title={`Found ${names.length === 1 ? names[0] : `${names.length} MODC computers`} on your network`} subtitle="Make this computer one of its nodes?" onClose={() => setOpen(false)} />
			<p className="muted" style={{margin: '0 4px 14px', lineHeight: 1.45}}>
				As a node, this computer joins the main and opens its dashboard. It’s the first step to one taking over if the main goes down. On the main, open Settings › Nodes › Add a node to get the code.
			</p>
			<JoinForm
				found={found}
				onJoined={() => {
					setOpen(false)
					void qc.invalidateQueries({queryKey: ['cluster.status']})
				}}
			/>
			<button className="btn block" style={{marginTop: 10}} onClick={no}>
				No, this is its own server
			</button>
		</Sheet>
	)
}

/** On a node's home screen: whose node it is, and the way to the main's dashboard. */
export function NodeBanner() {
	const status = useClusterStatus(true, 30_000)
	const m = status.data?.role === 'node' ? status.data.main : null
	if (!m) return null
	return (
		<a className="glass node-banner" href={mainUrl(m)} target="_blank" rel="noopener noreferrer">
			<span className="node-dot" data-online={m.online ? 'yes' : 'no'} aria-hidden="true" />
			<span className="main">
				<b>A node of {m.name}</b>
				<span>{m.online ? 'Open its dashboard' : 'The main isn’t answering right now'}</span>
			</span>
			<Icon name="open" size={18} />
		</a>
	)
}

/** In the desktop's top bar on a node: whose node it is, linking to the main's dashboard. */
export function NodeChip() {
	const status = useClusterStatus(true, 30_000)
	const m = status.data?.role === 'node' ? status.data.main : null
	if (!m) return null
	return (
		<a className="top-stat node-chip" href={mainUrl(m)} target="_blank" rel="noopener noreferrer" title={m.online ? `A node of ${m.name}. Open its dashboard` : `A node of ${m.name}, which isn’t answering right now`}>
			<span className="node-dot" data-online={m.online ? 'yes' : 'no'} aria-hidden="true" />
			Node of {m.name}
		</a>
	)
}
