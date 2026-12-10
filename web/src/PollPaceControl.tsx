// Owner control for how often machines are checked. Members never see it.
// A virtual machine and a system container load their own lists in child
// components, so other pages do not start those polls.
import {useContainers} from './containers/containerModel'
import {useMachines, usePaceSnapshot, useUser} from './data'
import {isOwner} from './isOwner'
import {containerPaceId, DAMAGED_SENTENCE, fastestEffective, paceSentence, resolvePace, type Level, type When} from './pollPace'
import {useSave} from './screens/formSheet'
import {Group, Segmented} from './ui'

const LEVELS: {id: Level; label: string}[] = [
	{id: 'normal', label: 'Normal'},
	{id: 'low', label: 'Low frequency'},
	{id: 'ultra', label: 'Ultra low frequency'},
]
const MODES: {id: 'system' | When; label: string}[] = [
	{id: 'system', label: 'System'},
	{id: 'fixed', label: 'Fixed'},
	{id: 'above', label: 'More often'},
	{id: 'below', label: 'Less often'},
]
const SYSTEM_FOOTER = 'Low frequency and Ultra low frequency check each computer less often. Open a machine to give that one its own rule.'

function PaceFields({title, id, systemFooter, shared, sharedNoun}: {
	title: string
	id?: string
	systemFooter?: string
	shared?: Level | null
	sharedNoun?: 'virtual machines' | 'system containers' | null
}) {
	const user = useUser()
	const snap = usePaceSnapshot().data
	const save = useSave()
	if (!isOwner(user.data) || !snap) return null
	const override = id ? snap.overrides[id] ?? null : null
	const mode: 'system' | When = override?.when ?? 'system'
	const level: Level = id ? (override?.level ?? snap.level) : snap.level
	const effective = id ? resolvePace(snap.level, override) : snap.level
	const sentence = id
		? paceSentence({system: snap.level, override, effective, shared: shared ?? null, sharedNoun: sharedNoun ?? null})
		: systemFooter ?? ''
	const footer = [sentence, snap.damaged ? DAMAGED_SENTENCE : ''].filter(Boolean).join(' ')
	const refresh = ['system.pollPace']
	const pickLevel = (next: Level) => {
		if (!id) {
			save.mutate({path: 'system.setPollPace', input: {level: next}, refresh})
			return
		}
		if (mode === 'system') return
		save.mutate({path: 'system.setPollPace', input: {id, level: next, when: mode}, refresh})
	}
	const pickMode = (next: 'system' | When) => {
		if (!id) return
		if (next === 'system') {
			if (override) save.mutate({path: 'system.setPollPace', input: {id, clear: true}, refresh})
			return
		}
		save.mutate({path: 'system.setPollPace', input: {id, level: override?.level ?? snap.level, when: next}, refresh})
	}
	return (
		<Group title={title} footer={footer}>
			{id && (
				<div style={{padding: '12px 12px 4px'}}>
					<Segmented label="Compared with the system" value={mode} options={MODES} onChange={pickMode} />
				</div>
			)}
			{(!id || mode !== 'system') && (
				<div style={{padding: '12px 12px 8px'}}>
					<Segmented label={title} value={level} options={LEVELS} onChange={pickLevel} />
				</div>
			)}
		</Group>
	)
}

function hostKeyOf(hostId: string) {
	return hostId && hostId !== 'server' ? hostId : 'server'
}

function VmPace({id, hostId}: {id: string; hostId: string}) {
	const owner = isOwner(useUser().data)
	if (!owner) return null
	return <VmPaceFields id={id} hostId={hostId} />
}

function VmPaceFields({id, hostId}: {id: string; hostId: string}) {
	const machines = useMachines().data ?? []
	const snap = usePaceSnapshot().data
	const hostKey = hostKeyOf(hostId)
	const ids = [hostKey]
	for (const m of machines) {
		if ((m.hostId || 'server') !== hostKey) continue
		if (/^[0-9a-f]{8}$/.test(m.id)) ids.push(m.id)
	}
	const shared = snap ? fastestEffective(snap, ids) : null
	return <PaceFields title="How often this machine is checked" id={id} shared={shared} sharedNoun="virtual machines" />
}

function ContainerPace({id, hostId}: {id: string; hostId: string}) {
	const owner = isOwner(useUser().data)
	if (!owner) return null
	return <ContainerPaceFields id={id} hostId={hostId} />
}

function ContainerPaceFields({id, hostId}: {id: string; hostId: string}) {
	const rows = useContainers(true).data ?? []
	const snap = usePaceSnapshot().data
	const hostKey = hostKeyOf(hostId)
	const ids: string[] = []
	for (const c of rows) {
		if ((c.hostId || 'server') !== hostKey || c.status !== 'running') continue
		const pid = containerPaceId(c.name, c.hostId)
		if (pid) ids.push(pid)
	}
	const shared = snap ? fastestEffective(snap, ids) : null
	return <PaceFields title="How often this machine is checked" id={id} shared={shared} sharedNoun="system containers" />
}

export function PollPaceControl(props: {kind: 'system'} | {kind: 'server' | 'computer'; id: string} | {kind: 'vm'; id: string; hostId: string} | {kind: 'container'; id: string; hostId: string}) {
	if (props.kind === 'vm') return <VmPace id={props.id} hostId={props.hostId} />
	if (props.kind === 'container') return <ContainerPace id={props.id} hostId={props.hostId} />
	if (props.kind === 'system') return <PaceFields title="Checking the computers" systemFooter={SYSTEM_FOOTER} />
	return <PaceFields title="How often this machine is checked" id={props.id} />
}
