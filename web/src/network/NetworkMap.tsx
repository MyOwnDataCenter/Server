import {useContext, useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import {query} from '../api'
import {Icon, type IconName} from '../icons'
import {InWindow} from '../ui'
import {
	ALL_SHOWN,
	columnsOf,
	counts,
	findSelected,
	guestLine,
	isUp,
	KIND_WORD,
	portText,
	type GuestKind,
	type MapGuest,
	type NetworkMap as Map,
	type Selected,
	type Shown,
} from './view'

const GUEST_ICON: Record<GuestKind, IconName> = {vm: 'machine', container: 'category', app: 'apps'}
const FILTERS: {id: keyof Shown; label: string}[] = [
	{id: 'computers', label: 'Computers'},
	{id: 'vm', label: 'Virtual machines'},
	{id: 'container', label: 'Containers'},
	{id: 'app', label: 'Apps'},
]

function when(at: number) {
	const s = Math.max(0, Math.round((Date.now() - at) / 1000))
	return s < 10 ? 'just now' : s < 60 ? `${s} s ago` : `${Math.round(s / 60)} min ago`
}

function Dot({up}: {up: boolean}) {
	return <span className={`net-dot${up ? ' up' : ''}`} aria-label={up ? 'running' : 'not running'} role="img" />
}

function GuestChip({g, selected, onPick}: {g: MapGuest; selected: boolean; onPick: () => void}) {
	return (
		<button className={`net-guest${selected ? ' selected' : ''}${g.ownAddress ? ' own' : ''}`} aria-pressed={selected} onClick={onPick}>
			<Icon name={GUEST_ICON[g.kind]} size={16} />
			<span className="net-guest-text">
				<b>{g.name}</b>
				<span>{guestLine(g)}</span>
			</span>
			<Dot up={isUp(g.state)} />
		</button>
	)
}

export function NetworkMap({onBack, onOpenMachines}: {onBack?: () => void; onOpenMachines?: () => void}) {
	const inWindow = useContext(InWindow)
	const map = useQuery({queryKey: ['network.map'], queryFn: () => query<Map>('network.map'), refetchInterval: 15_000})
	const [shown, setShown] = useState<Shown>(ALL_SHOWN)
	const [search, setSearch] = useState('')
	const [sel, setSel] = useState<Selected>({kind: 'server', id: 'server'})
	const columns = columnsOf(map.data, shown, search)
	const n = counts(map.data)
	const picked = findSelected(map.data, sel)
	const pick = (s: Selected) => setSel((cur) => (cur && s && cur.kind === s.kind && cur.id === s.id ? cur : s))

	return (
		<div className="stagger net-map">
			<div style={{display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap'}}>
				{onBack && !inWindow && (
					<button className="round-btn" aria-label="Back" onClick={onBack}>
						<Icon name="back" size={20} />
					</button>
				)}
				<div style={{flex: '1 1 240px'}}>
					<h1 className="title" style={{margin: 0}}>
						Network
					</h1>
					<p className="subtitle">
						{map.data
							? `${n.computers} computer${n.computers === 1 ? '' : 's'} · ${n.vm} VM${n.vm === 1 ? '' : 's'} · ${n.container} container${n.container === 1 ? '' : 's'} · ${n.app} app${n.app === 1 ? '' : 's'} · updated ${when(map.data.asOf)}`
							: 'What runs where on your network.'}
					</p>
				</div>
				<label className="net-search">
					<Icon name="search" size={16} />
					<input type="search" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Find a computer, app or address" aria-label="Find a computer, app or address" />
				</label>
			</div>

			<div className="net-filters" role="group" aria-label="Show on the map">
				{FILTERS.map((f) => (
					<button key={f.id} className={`net-filter${shown[f.id] ? ' on' : ''}`} aria-pressed={shown[f.id]} onClick={() => setShown((s) => ({...s, [f.id]: !s[f.id]}))}>
						{f.label}
						{map.data && <span className="net-count">{n[f.id]}</span>}
					</button>
				))}
			</div>

			{map.isError && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{(map.error as Error).message}
				</div>
			)}
			{map.isLoading && <p className="subtitle">Reading your network…</p>}

			{map.data && (
				<div className="net-body">
					<div className="net-canvas" aria-label="Network map">
						<div className="net-tree">
							<div className="net-node net-internet">
								<Icon name="cloud" size={18} />
								<span>Internet</span>
							</div>
							<div className="net-stem" aria-hidden="true" />
							<button className={`net-node net-router${sel?.kind === 'router' ? ' selected' : ''}`} aria-pressed={sel?.kind === 'router'} onClick={() => pick({kind: 'router', id: 'router'})} disabled={!map.data.gateway}>
								<Icon name="network" size={20} />
								<span className="net-node-text">
									<b>Router</b>
									<span>{map.data.gateway ? map.data.gateway.address : 'Not found'}</span>
								</span>
							</button>
							<div className="net-stem" aria-hidden="true" />
							<div className="net-columns">
								{columns.map((col) => {
									const isSel = col.server ? sel?.kind === 'server' : sel?.kind === 'computer' && sel.id === col.id
									return (
										<div key={col.id} className="net-col">
											<div className="net-drop" aria-hidden="true" />
											<button
												className={`net-node net-computer${col.server ? ' server' : ''}${col.online ? '' : ' offline'}${isSel ? ' selected' : ''}`}
												aria-pressed={isSel}
												onClick={() => pick(col.server ? {kind: 'server', id: 'server'} : {kind: 'computer', id: col.id})}
											>
												<Icon name={col.server ? 'server' : 'machine'} size={20} />
												<span className="net-node-text">
													<b>{col.name}</b>
													<span>{col.detail}</span>
													<span className="net-addr">{col.addresses[0] ?? (col.online ? '' : 'last seen offline')}</span>
												</span>
											</button>
											{col.guests.length > 0 && (
												<div className="net-guests" role="list" aria-label={`Runs on ${col.name}`}>
													{col.guests.map((g) => (
														<div role="listitem" key={`${g.kind}:${g.id}`}>
															<GuestChip g={g} selected={sel?.kind === g.kind && sel.id === g.id} onPick={() => pick({kind: g.kind, id: g.id})} />
														</div>
													))}
												</div>
											)}
										</div>
									)
								})}
							</div>
						</div>
					</div>

					<aside className="net-detail" aria-label="Details">
						{!picked && <p className="subtitle">Pick something on the map to see what it is and where it runs.</p>}
						{picked?.kind === 'router' && (
							<>
								<h2 className="net-detail-title">Router</h2>
								<dl className="net-facts">
									<div className="wide"><dt>Address</dt><dd>{picked.router.address}</dd></div>
									{picked.router.iface && <div><dt>Reached through</dt><dd>{picked.router.iface}</dd></div>}
								</dl>
								<p className="net-note">The way out to the internet for this server, from its own routing table.</p>
							</>
						)}
						{(picked?.kind === 'server' || picked?.kind === 'computer') && (
							<>
								<h2 className="net-detail-title">{picked.kind === 'server' ? picked.server.name : picked.computer.name}</h2>
								<dl className="net-facts">
									<div><dt>Kind</dt><dd>{picked.kind === 'server' ? 'This server' : 'Joined computer'}</dd></div>
									{picked.kind === 'computer' && <div><dt>System</dt><dd>{picked.computer.os || 'Unknown'}</dd></div>}
									{picked.kind === 'computer' && <div><dt>Status</dt><dd>{picked.computer.online ? 'Online' : 'Offline'}</dd></div>}
									<div className="wide"><dt>Address</dt><dd>{(picked.kind === 'server' ? picked.server.addresses : picked.computer.addresses).join(', ') || 'Unknown'}</dd></div>
									<div><dt>Runs</dt><dd>{picked.guests.length ? `${picked.guests.length} thing${picked.guests.length === 1 ? '' : 's'}` : 'Nothing yet'}</dd></div>
								</dl>
								{onOpenMachines && (
									<div className="net-actions">
										<button className="btn" onClick={onOpenMachines}>
											Open in Machines
										</button>
									</div>
								)}
							</>
						)}
						{picked?.kind === 'guest' && (
							<>
								<h2 className="net-detail-title">{picked.guest.name}</h2>
								<dl className="net-facts">
									<div><dt>Kind</dt><dd>{picked.guest.kind === 'vm' ? 'Virtual machine' : picked.guest.kind === 'container' ? 'LXC container' : 'App'}</dd></div>
									<div><dt>Runs on</dt><dd>{picked.hostName}</dd></div>
									<div><dt>State</dt><dd>{picked.guest.state || 'Unknown'}</dd></div>
									{picked.guest.lanName && <div><dt>Name</dt><dd>{picked.guest.lanName}</dd></div>}
									<div className="wide"><dt>Address</dt><dd>{picked.guest.addresses.join(', ') || (picked.guest.ownAddress ? 'Own address on the network' : 'Behind its computer')}</dd></div>
									{picked.guest.ports.length > 0 && <div className="wide"><dt>Ports</dt><dd>{portText(picked.guest.ports)}{picked.guest.expose === 'local' ? ' · local only' : picked.guest.expose === 'open' ? ' · open' : ''}</dd></div>}
									{picked.guest.connector && <div><dt>Connector</dt><dd>{picked.guest.connector.online ? 'Connected' : 'Not connected'}</dd></div>}
								</dl>
								<p className="net-note">
									{picked.guest.ownAddress
										? `${KIND_WORD[picked.guest.kind] === 'App' ? 'This app' : 'It'} has its own address on your network, like any other device.`
										: `It reaches the network through ${picked.hostName}.`}
								</p>
								{onOpenMachines && picked.guest.kind !== 'app' && (
									<div className="net-actions">
										<button className="btn" onClick={onOpenMachines}>
											Open in Machines
										</button>
									</div>
								)}
							</>
						)}
					</aside>
				</div>
			)}
		</div>
	)
}
