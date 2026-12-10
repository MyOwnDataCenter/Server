// Settings → Names on your network: the name server (ha.lan on every device), how to point the network
// at it, and the names of this server and every machine. Apps are named on their own page.
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'
import {useState, type CSSProperties} from 'react'

import {mutate, query} from '../api'
import {Group, Row, Sheet, SheetHeader, Switch, haptic, useConfirm, useToast} from '../ui'
import {Icon, type IconName} from '../icons'

export type NamesStatus = {
	on: boolean
	suffix: string
	server: string
	addresses: string[]
	dns: {on: boolean; listening: string[]; errors: Record<string, string>; upstream: string[]} | null
	mdns: {ok: boolean; why: string}
}
export type NameRow = {kind: 'server' | 'computer' | 'vm' | 'container'; id: string; name: string; label: string; auto: boolean; address: string; hostId?: string}

const KIND: Record<NameRow['kind'], {icon: IconName; color: string; what: string}> = {
	server: {icon: 'server', color: '#6366f1', what: 'This server'},
	computer: {icon: 'machine', color: '#0ea5e9', what: 'Computer'},
	vm: {icon: 'vm', color: '#a855f7', what: 'Virtual machine'},
	container: {icon: 'category', color: '#f59e0b', what: 'Container'},
}

/** The line under a name: what it is, and where it points now. */
export function nameSub(row: NameRow) {
	const what = KIND[row.kind]?.what ?? row.kind
	if (!row.label) return `${what} · no name`
	return `${what}${row.name && row.name !== row.label ? ` ${row.name}` : ''}${row.address ? ` · ${row.address}` : ' · not reachable now'}${row.auto ? ' · its own name' : ''}`
}

export function NetworkNamesRow() {
	const [open, setOpen] = useState(false)
	const status = useQuery({queryKey: ['names.status'], queryFn: () => query<NamesStatus>('names.status'), staleTime: 30_000})
	return (
		<>
			<Row
				icon="network"
				color="#22c55e"
				label="Names on your network"
				sub={status.data?.on ? `On · ${status.data.server}.${status.data.suffix} and every app and machine` : 'Open apps and machines by name, like ha.lan'}
				onClick={() => (haptic(8), setOpen(true))}
			/>
			{open && <NetworkNamesSheet onClose={() => setOpen(false)} />}
		</>
	)
}

export function NetworkNamesSheet({onClose}: {onClose: () => void}) {
	const qc = useQueryClient()
	const toast = useToast()
	const confirm = useConfirm()
	const status = useQuery({queryKey: ['names.status'], queryFn: () => query<NamesStatus>('names.status'), refetchInterval: 5000})
	const list = useQuery({queryKey: ['names.list'], queryFn: () => query<NameRow[]>('names.list'), refetchInterval: 15_000})
	const [editing, setEditing] = useState<{key: string; value: string} | null>(null)
	const turn = useMutation({
		mutationFn: (on: boolean) => mutate<NamesStatus>('names.setOn', {on}),
		onSuccess: async (s) => {
			toast(s.on ? 'The name server is on' : 'The name server is off')
			await qc.invalidateQueries({queryKey: ['names.status']})
			await qc.invalidateQueries({queryKey: ['apps.list']})
		},
		onError: (e) => toast((e as Error).message, true),
	})
	const rename = useMutation({
		mutationFn: (p: {row: NameRow; name: string}) => mutate<{name: string}>('names.set', {kind: p.row.kind, id: p.row.id, name: p.name}),
		onSuccess: async (r, p) => {
			toast(r.name ? `${p.row.name || 'It'} is ${r.name}.${status.data?.suffix ?? 'lan'}` : `${p.row.name || 'It'} has no name now`)
			setEditing(null)
			await qc.invalidateQueries({queryKey: ['names.list']})
			await qc.invalidateQueries({queryKey: ['names.status']})
		},
		onError: (e) => toast((e as Error).message, true),
	})
	const s = status.data
	const suffix = s?.suffix ?? 'lan'
	const choose = async (on: boolean) => {
		if (on) {
			const ok = await confirm({
				title: 'Turn on the name server?',
				body: `This server answers names like ${s?.server ?? 'modc'}.${suffix} and ha.${suffix} for your home network (port 53), and opens apps by name without a port (80 and 443). Those ports open to your home network and Tailscale only. Every other lookup is passed to your network’s own DNS server unchanged.`,
				confirm: 'Turn on',
				icon: 'network',
			})
			if (!ok) return
		}
		turn.mutate(on)
	}
	const dnsErrors = Object.values(s?.dns?.errors ?? {})
	const address = s?.addresses[0] ?? ''
	return (
		<Sheet open onClose={onClose} label="Names on your network" tall>
			<SheetHeader icon={<Icon name="network" size={30} />} title="Names on your network" subtitle="Open apps and machines by name, wherever they run" onClose={onClose} />
			<Group title="Name server" footer={`Names follow what they belong to: move an app or a virtual machine to another computer and its name points there. Without the name server, apps still answer as name.local on most devices.`}>
				<Row icon="network" color="#22c55e" label="Name server" sub={s?.on ? `Answers .${suffix} names for your network` : 'Off'} trailing={<Switch label="Name server" on={!!s?.on} disabled={!s || turn.isPending} onChange={(on) => void choose(on)} />} />
			</Group>
			{s?.on && (
				<div className="glass card" style={{marginBottom: 16, borderRadius: 18}}>
					<b style={{fontSize: 15, display: 'block', marginBottom: 6}}>Point your network at it</b>
					<p className="prose" style={{margin: '0 0 10px', fontSize: 14}}>
						In your router’s settings, set the DNS server to <b className="mono">{address || 'this server’s address'}</b>. Phones and computers pick it up when they next connect. If your router can send just <span className="mono">.{suffix}</span> names to another server (conditional forwarding), use that instead. When you’re away, Tailscale’s DNS settings can do the same.
					</p>
					{dnsErrors.length > 0 && (
						<div className="error" role="alert" style={{marginBottom: 10}}>
							<Icon name="alert" size={18} />
							{dnsErrors[0]}
						</div>
					)}
					<div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
						<a className="btn" href={`http://${s.server}.${suffix}/__modc/check`} target="_blank" rel="noreferrer">
							<Icon name="check" size={18} /> Check this device
						</a>
					</div>
					{s.dns && (
						<p className="muted" style={{fontSize: 12.5, margin: '10px 0 0'}}>
							Listening on {s.dns.listening.join(', ') || 'nothing yet'}. Other lookups go to {s.dns.upstream.join(', ') || 'no DNS server found'}.
						</p>
					)}
				</div>
			)}
			<div className="section-head" style={{margin: '8px 0 8px'}}>
				<h2>Machines</h2>
			</div>
			{list.isLoading && <p className="muted">Looking…</p>}
			{list.error && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{(list.error as Error).message}
				</div>
			)}
			{list.data && (
				<div className="glass group" style={{'--inset': '62px'} as CSSProperties}>
					{list.data.map((row) => {
						const key = `${row.kind}:${row.id}`
						const k = KIND[row.kind]
						const edit = editing?.key === key
						return (
							<div key={key}>
								<Row
									icon={k?.icon ?? 'network'}
									color={row.label ? k?.color : '#8e8e93'}
									label={row.label ? `${row.label}.${suffix}` : row.name || row.id}
									sub={nameSub(row)}
									onClick={() => setEditing(edit ? null : {key, value: row.label})}
								/>
								{edit && (
									<div style={{display: 'flex', gap: 8, alignItems: 'center', padding: '4px 14px 12px 62px'}}>
										<input
											className="field mono"
											aria-label={`Name for ${row.name || row.id}`}
											style={{flex: 1, minWidth: 0, padding: '8px 10px'}}
											value={editing.value}
											placeholder="name"
											spellCheck={false}
											autoCapitalize="off"
											autoCorrect="off"
											onChange={(e) => setEditing({key, value: e.target.value.toLowerCase().replace(/\.(lan|local)$/, '').replace(/[^a-z0-9-]/g, '').slice(0, 63)})}
										/>
										<span className="muted mono">.{suffix}</span>
										<button type="button" className="btn small primary" disabled={rename.isPending} onClick={() => rename.mutate({row, name: editing.value})}>
											{editing.value ? 'Save' : 'No name'}
										</button>
									</div>
								)}
							</div>
						)
					})}
				</div>
			)}
			<p className="footer-note" style={{textAlign: 'left'}}>
				A machine’s name points at its own address when devices on your network can reach it, or else at the computer it runs on. Apps are named on their own page, or when you install them.
			</p>
		</Sheet>
	)
}
