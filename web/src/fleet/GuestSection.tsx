// A host's virtual machines, or its containers: the count and Add, then the filter, then the rows.
import {useState, type ReactNode} from 'react'

import {type Machine} from '../api'
import {FilterBar} from '../FilterBar'
import {Icon} from '../icons'
import {Row, StatusPill, haptic, machineStatus} from '../ui'
import {guestListed, guestListStatus, guestReach, type GuestListFilter} from './machineManagerLogic'

export function GuestSection({
	total,
	running,
	shown,
	query,
	onQuery,
	queryLabel,
	slotsLabel,
	filter,
	onFilter,
	addLabel,
	onAdd,
	children,
}: {
	total: number
	running: number
	shown: number
	query: string
	onQuery: (value: string) => void
	queryLabel: string
	slotsLabel: string
	filter: GuestListFilter
	onFilter: (filter: GuestListFilter) => void
	addLabel?: string
	onAdd?: () => void
	children: ReactNode
}) {
	const status = guestListStatus({shown, total, running, filter})
	const slots: {id: GuestListFilter; label: string}[] = [
		{id: 'all', label: 'All'},
		{id: 'running', label: 'Running'},
		{id: 'stopped', label: 'Stopped'},
	]
	return (
		<div className="guest-list">
			<div className="mm-top">
				<p className="subtitle">
					{status.shown && <span>{status.shown}</span>}
					{status.shown && <span className="mm-status-gap"> · </span>}
					<span>{status.running}</span>
				</p>
				{onAdd && addLabel && (
					<div className="mm-add">
						<button type="button" className="btn primary small mm-add-btn" aria-label={addLabel} onClick={() => (haptic(6), onAdd())}>
							<Icon name="plus" size={18} stroke={2.4} />
						</button>
					</div>
				)}
			</div>
			<FilterBar
				query={query}
				onQuery={onQuery}
				queryLabel={queryLabel}
				placeholder="Name"
				slotsLabel={slotsLabel}
				slots={slots.map((slot) => ({...slot, pressed: filter === slot.id}))}
				onSlot={onFilter}
			/>
			{children}
		</div>
	)
}

export function useGuestFilter() {
	const [query, setQuery] = useState('')
	const [filter, setFilter] = useState<GuestListFilter>('all')
	return {query, setQuery, filter, setFilter}
}

/** Virtual machines on one host. The tab name is the title, so this row is the count and Add. */
export function VmSection({name, vms, onOpen, onCreate}: {name: string; vms: Machine[]; onOpen?: (id: string) => void; onCreate?: () => void}) {
	const {query, setQuery, filter, setFilter} = useGuestFilter()
	const running = vms.filter((vm) => guestReach(vm.state) === 'running').length
	const rows = vms.filter((vm) => guestListed(guestReach(vm.state), filter, vm.name, query))
	return (
		<GuestSection
			total={vms.length}
			running={running}
			shown={rows.length}
			query={query}
			onQuery={setQuery}
			queryLabel="Find a virtual machine"
			slotsLabel="Which virtual machines"
			filter={filter}
			onFilter={setFilter}
			addLabel="Create a virtual machine"
			onAdd={onCreate}
		>
			{vms.length === 0 ? (
				<p className="quiet">No virtual machines on {name}.</p>
			) : rows.length === 0 ? (
				<p className="quiet">No virtual machines match.</p>
			) : (
				rows.map((vm) => {
					const reach = machineStatus(vm.state, vm.installProgress)
					return (
						<Row
							key={vm.id}
							icon="machine"
							label={vm.name}
							sub="Virtual machine"
							value={<StatusPill kind={reach.kind} label={reach.label} />}
							onClick={onOpen ? () => (haptic(6), onOpen(vm.id)) : undefined}
						/>
					)
				})
			)}
		</GuestSection>
	)
}
