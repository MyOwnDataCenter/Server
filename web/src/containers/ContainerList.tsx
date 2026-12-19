import {useState, type ReactNode} from 'react'

import {GuestSection, useGuestFilter} from '../fleet/GuestSection'
import {containerDownloadLabel, guestListed, guestReach} from '../fleet/machineManagerLogic'
import {containerFleetId, SERVER_FLEET_ID} from '../fleet/list'
import {Row, StatusPill, haptic} from '../ui'
import {containerPill, osColor, osLabel, useContainerStatus, useContainers, type Container} from './containerModel'
import {ContainerDetail} from './ContainerDetail'
import {CreateContainer, SetUp} from './CreateContainerSheet'

function ContainerListBody({
	rows,
	empty,
	canCreate,
	addLabel,
	onCreate,
	onOpen,
}: {
	rows: Container[]
	empty: ReactNode
	canCreate: boolean
	addLabel: string
	onCreate: () => void
	onOpen: (name: string) => void
}) {
	const {query, setQuery, filter, setFilter} = useGuestFilter()
	const running = rows.filter((c) => guestReach(c.status) === 'running').length
	const shown = rows.filter((c) => guestListed(guestReach(c.status), filter, c.name, query))
	return (
		<GuestSection
			total={rows.length}
			running={running}
			shown={shown.length}
			query={query}
			onQuery={setQuery}
			queryLabel="Find a container"
			slotsLabel="Which containers"
			filter={filter}
			onFilter={setFilter}
			addLabel={addLabel}
			onAdd={canCreate ? onCreate : undefined}
		>
			{rows.length === 0 ? empty : shown.length === 0 ? <p className="quiet">No containers match.</p> : shown.map((c) => <ContainerRow key={c.name} c={c} onOpen={() => onOpen(c.name)} />)}
		</GuestSection>
	)
}

function ContainerRow({c, onOpen}: {c: Container; onOpen: () => void}) {
	const pill = containerPill(c)
	const download = containerDownloadLabel(c.progress)
	const aside = [osLabel(c) || (c.from ? `from ${c.from}` : ''), c.addresses.find((a) => a.family === 'IPv4')?.address, c.tags.join(', ')].filter(Boolean).join(' · ') || 'Container'
	return (
		<Row
			icon="category"
			color={osColor(c.os)}
			label={c.name}
			sub={download ? aside : c.progress || aside}
			trailing={<StatusPill {...pill} />}
			onClick={() => (haptic(6), onOpen())}
		/>
	)
}

export function ContainersPanel({serverName, onOpen}: {serverName: string; onOpen?: (id: string) => void}) {
	const status = useContainerStatus()
	const ready = status.data?.available === true
	const list = useContainers(ready)
	const [open, setOpen] = useState<string | null>(null)
	const [creating, setCreating] = useState(false)

	if (status.isLoading) return <div className="skeleton" style={{height: 120, borderRadius: 16}} />
	if (status.data && !status.data.available) return <SetUp status={status.data} onCheck={() => status.refetch()} checking={status.isFetching} />
	if (status.isError) return <p className="quiet">{(status.error as Error).message}</p>

	const rows = (list.data ?? []).filter((c) => !c.hostId || c.hostId === SERVER_FLEET_ID)
	const current = open ? rows.find((c) => c.name === open) : null
	if (creating)
		return (
			<CreateContainer
				lockedHost={{id: SERVER_FLEET_ID, name: serverName}}
				onDone={() => setCreating(false)}
				existing={rows.map((c) => c.name)}
				serverName={serverName}
			/>
		)
	return (
		<>
			{list.isLoading ? (
				<div className="skeleton" style={{height: 80, borderRadius: 16}} />
			) : (
				<ContainerListBody
					rows={rows}
					canCreate
					addLabel="Add a container"
					onCreate={() => setCreating(true)}
					onOpen={(name) => (onOpen ? onOpen(containerFleetId(rows.find((row) => row.name === name) ?? {name})) : setOpen(name))}
					empty={<p className="quiet">No containers on {serverName}. A container is a lightweight Linux system that shares this server’s kernel: it starts in seconds and uses far less memory than a virtual machine.</p>}
				/>
			)}
			{!onOpen && open && current && <ContainerSheet c={current} all={rows} onClose={() => setOpen(null)} onOpen={setOpen} />}
		</>
	)
}

/** LXC containers on one joined computer: the same list, page, and creator as this server, locked to that computer. */
export function HostContainers({hostId, hostName, canCreate, onOpen}: {hostId: string; hostName: string; canCreate: boolean; onOpen?: (id: string) => void}) {
	const list = useContainers(true)
	const [open, setOpen] = useState<string | null>(null)
	const [creating, setCreating] = useState(false)
	const rows = (list.data ?? []).filter((c) => c.hostId === hostId)
	if (list.isLoading && !list.data) return <div className="skeleton" style={{height: 80, borderRadius: 16}} />
	if (list.isError) return <p className="quiet">{(list.error as Error).message}</p>
	if (creating)
		return (
			<CreateContainer
				lockedHost={{id: hostId, name: hostName}}
				onDone={() => setCreating(false)}
				existing={(list.data ?? []).map((c) => c.name)}
				backLabel={hostName}
				serverName={hostName}
			/>
		)
	const current = open ? (rows.find((c) => c.name === open) ?? null) : null
	return (
		<>
			<ContainerListBody
				rows={rows}
				canCreate={canCreate}
				addLabel="Add a container"
				onCreate={() => setCreating(true)}
				onOpen={(name) => (onOpen ? onOpen(containerFleetId({name, hostId})) : setOpen(name))}
				empty={<p className="quiet">No containers on {hostName}.</p>}
			/>
			{!onOpen && current && <ContainerSheet c={current} all={list.data ?? rows} onClose={() => setOpen(null)} onOpen={setOpen} />}
		</>
	)
}

/** An LXC container opened from this server or a joined computer. The page has its own header, so it is not wrapped in a second sheet. */
export function ContainerSheet({c, all, onClose, onOpen}: {c: Container; all: Container[]; onClose: () => void; onOpen: (name: string) => void}) {
	return <ContainerDetail page c={c} all={all} onBack={onClose} onOpen={onOpen} />
}
