import {useEffect, useMemo, useRef, useState} from 'react'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query, type Machine} from '../api'
import {useContainers, type Container} from '../containers/containerModel'
import {containerSetupUrl} from '../containers/setupTask'
import {useMachines} from '../data'
import {ConnectorTask} from '../swarm/ConnectorTask'
import {useSwarm} from '../swarm/Swarm'
import {isContainerAgent, isGuestAgent} from '../swarm/guestLink'
import {Sheet, useConfirm, useToast} from '../ui'
import {containerFleetId, SERVER_FLEET_ID} from './list'
import {canStartMove, initialMoveMode, moveDestinations, offlineShutdownPlan, type MoveHost, type MovePreview} from './moveGuest'
import {formatMoveBytes, moveWalk, restoreGate, type WalkChoice} from './moveWalk'
import {rememberMovePin} from './movePin'
import {usePins} from './PinButton'
import {shutdownTimeoutOf} from '../machines/api'

// suggestedHostId: the computer chosen when it opens (a suggestion from Optimize); any other can still be picked.
// onStarted: told the computer once the move is under way (Optimize shows it as moving).
type Common = {open: boolean; onClose: () => void; currentHostId: string; name: string; embedded?: boolean; suggestedHostId?: string; onStarted?: (hostId: string) => void}
type Props = Common & ({kind: 'vm'; id: string} | {kind: 'container'})

export function MoveGuestSheet(props: Props) {
	const swarm = useSwarm()
	const toast = useToast()
	const confirm = useConfirm()
	const qc = useQueryClient()
	const machines = useMachines()
	const containers = useContainers(props.kind === 'container')
	const [shutting, setShutting] = useState(false)
	const pins = usePins()
	const [hostId, setHostId] = useState<string | null>(null)
	const picked = useRef(false)
	const [mode, setMode] = useState<'live' | 'offline'>('offline')
	const [choice, setChoice] = useState<WalkChoice | null>(null)
	const [placed, setPlaced] = useState<Record<string, string>>({})
	const [handledFailure, setHandledFailure] = useState(0)
	const [restore, setRestore] = useState<{holding?: boolean; ok?: boolean; hostId?: string; paths?: string[]; devices?: string[]}>({})
	const grant = props.kind === 'vm' ? 'vms' : 'containers'
	const destinations = useMemo(() => {
		const hosts: MoveHost[] = [{id: 'server', name: 'This server', grant: true}]
		for (const agent of swarm.data ?? []) {
			if (isGuestAgent(agent) || isContainerAgent(agent)) continue
			hosts.push({id: agent.id, name: agent.name, grant: !!(agent.allowed?.[grant] && agent.on?.[grant]), guest: false})
		}
		return moveDestinations(hosts, props.currentHostId || 'server')
	}, [swarm.data, props.currentHostId, grant])
	useEffect(() => {
		if (!props.embedded && !props.open) return
		setHostId((current) => {
			// The suggestion wins until the person picks one, even if the computers load after this opens.
			if (!picked.current && props.suggestedHostId && destinations.some((h) => h.id === props.suggestedHostId)) return props.suggestedHostId
			if (current && destinations.some((h) => h.id === current)) return current
			return destinations[0]?.id ?? null
		})
	}, [props.embedded, props.open, destinations, props.suggestedHostId])
	useEffect(() => {
		setChoice(null)
		setPlaced({})
	}, [hostId])
	const selected = choice ?? 'relocate'
	const preview = useQuery({
		queryKey: ['movePreview', props.kind, props.kind === 'vm' ? props.id : props.name, hostId, selected, placed],
		enabled: (!!props.open || !!props.embedded) && !!hostId,
		queryFn: () => {
			if (!hostId) throw new Error('Choose a computer')
			const storage = {choice: selected, destinations: placed}
			if (props.kind === 'vm') return query<MovePreview>('machines.movePreview', {id: props.id, hostId, mode: 'offline', ...storage})
			return query<MovePreview>('containers.movePreview', {name: props.name, ...(props.currentHostId && props.currentHostId !== 'server' ? {hostId: props.currentHostId} : {}), toHostId: hostId, mode: 'offline', ...storage})
		},
		refetchInterval: (current) => {
			const body = current.state.data
			if (!body?.lent?.length || selected === 'start' || body.storage?.ready) return false
			return 3000
		},
	})
	useEffect(() => {
		if (!preview.data || preview.data.lent?.length) return
		setMode(initialMoveMode(preview.data.live.ok))
	}, [preview.data])
	const data = preview.data ?? null
	const guestHost = props.currentHostId || 'server'
	const listedState = props.kind === 'vm'
		? machines.data?.find((m) => m.id === props.id)?.state
		: containers.data?.find((c) => c.name === props.name && (c.hostId && c.hostId !== 'server' ? c.hostId : 'server') === guestHost)?.status
	const guestStopped = listedState === 'stopped'
	const walk = moveWalk({
		kind: props.kind,
		lent: data?.lent ?? [],
		choice,
		liveOk: data?.live.ok === true,
		previewOk: !!data && !preview.isFetching && (data.offline.ok || data.live.ok),
		storageReady: data?.storage?.ready === true,
		guestStopped,
		destinations: placed,
	})
	const moving: 'live' | 'offline' = walk.show ? (walk.live ? 'live' : 'offline') : mode
	const move = useMutation({
		mutationFn: () => {
			if (!hostId) throw new Error('Choose a computer')
			const lent = preview.data?.lent?.length ? {choice: selected, destinations: placed} : {}
			if (props.kind === 'vm') return mutate('machines.move', {id: props.id, hostId, mode: moving, ...lent})
			return mutate('containers.move', {name: props.name, ...(props.currentHostId && props.currentHostId !== 'server' ? {hostId: props.currentHostId} : {}), toHostId: hostId, mode: moving, ...lent})
		},
		onSuccess: (result) => {
			if (props.kind === 'container' && hostId) {
				const fromHost = props.currentHostId || SERVER_FLEET_ID
				const computer = (id: string) => (id && id !== SERVER_FLEET_ID ? id : SERVER_FLEET_ID)
				const from = {kind: 'machine' as const, id: containerFleetId({name: props.name, hostId: fromHost}), computer: computer(fromHost)}
				const to = {kind: 'machine' as const, id: containerFleetId({name: props.name, hostId}), computer: computer(hostId)}
				const jobId = result && typeof result === 'object' && typeof (result as {jobId?: unknown}).jobId === 'string' ? (result as {jobId: string}).jobId : ''
				if (/^[0-9a-f]{16}$/.test(jobId)) rememberMovePin(jobId, from, to)
				else pins.replace(from, to)
			}
			toast(`${props.name} is moving`)
			if (hostId) props.onStarted?.(hostId)
			props.onClose()
		},
		onError: (error: Error) => toast(error.message, true),
	})
	const cancelMove = useMutation({
		mutationFn: (expected: {hostId: string; paths: string[]; devices: string[]}) => {
			if (props.kind === 'vm') return mutate<{ok?: boolean}>('machines.moveCancel', {id: props.id, expected})
			return mutate<{ok?: boolean}>('containers.moveCancel', {name: props.name, ...(guestHost !== 'server' ? {hostId: guestHost} : {}), expected})
		},
		onSuccess: (back) => setRestore((current) => ({...current, holding: true, ok: back?.ok === true})),
		onError: () => setRestore((current) => ({...current, holding: true, ok: false})),
	})
	const gate = restoreGate(restore)
	useEffect(() => {
		if (!restore.holding || restore.ok === true) return
		const timer = window.setInterval(() => {
			if (!cancelMove.isPending && restore.hostId) cancelMove.mutate({hostId: restore.hostId, paths: restore.paths ?? [], devices: restore.devices ?? []})
		}, 3000)
		return () => window.clearInterval(timer)
	}, [restore.holding, restore.ok, restore.hostId, restore.paths, restore.devices, cancelMove.isPending, cancelMove.mutate])
	const liveReason = data?.live.reason
	const warnings = walk.show || mode === 'offline' ? (data?.offline.warnings ?? []) : []
	const moveError = (move.error as Error | undefined)?.message ?? ''
	const setupHost = useMemo(() => {
		if (!/has to allow container moves/i.test(moveError)) return null
		const agents = (swarm.data ?? []).filter((agent) => !isGuestAgent(agent) && !isContainerAgent(agent))
		const named = agents
			.filter((agent) => agent.name && moveError.includes(agent.name))
			.sort((a, b) => b.name.length - a.name.length)[0]
		if (named) return {id: named.id, name: named.name}
		const dest = destinations.find((host) => host.id === hostId)
		if (dest && dest.id !== 'server') return {id: dest.id, name: dest.name}
		if (props.currentHostId && props.currentHostId !== 'server') {
			const source = (swarm.data ?? []).find((agent) => agent.id === props.currentHostId)
			if (source?.name) return {id: source.id, name: source.name}
		}
		return null
	}, [moveError, swarm.data, destinations, hostId, props.currentHostId])
	const showSetup = !!setupHost && handledFailure !== move.failureCount
	const ready = !gate.locked && !!hostId && !move.isPending && !shutting && !showSetup && (walk.show ? walk.proceed : canStartMove(mode, data))
	const close = () => { if (!gate.locked) props.onClose() }
	const readState = async () => {
		if (props.kind === 'vm') {
			const list = await qc.fetchQuery({queryKey: ['machines.list'], queryFn: () => query<Machine[]>('machines.list')})
			return list.find((m) => m.id === props.id)?.state
		}
		const list = await qc.fetchQuery({queryKey: ['containers.list'], queryFn: () => query<Container[]>('containers.list')})
		return list.find((c) => c.name === props.name && (c.hostId && c.hostId !== 'server' ? c.hostId : 'server') === guestHost)?.status
	}
	// A virtual machine still on after Shut down is turned off by the server after its own time (3 or 10
	// minutes), or keeps waiting when set to. Wait a little past that time, or 3 minutes when it keeps waiting.
	// The time comes from the list readState just loaded, not from a list that may not have arrived yet.
	const vmTimeoutNow = (): number | null => {
		if (props.kind !== 'vm') return null
		const list = qc.getQueryData<Machine[]>(['machines.list']) ?? machines.data
		return shutdownTimeoutOf(list?.find((m) => m.id === props.id)?.shutdownTimeout)
	}
	const waitUntilStopped = async () => {
		const vmTimeout = vmTimeoutNow()
		const end = Date.now() + (vmTimeout ? vmTimeout * 1000 + 30_000 : 180_000)
		for (;;) {
			if ((await readState()) === 'stopped') return
			if (Date.now() >= end) throw new Error(`${props.name} didn’t shut down fully. The move has not started.`)
			await new Promise((resolve) => setTimeout(resolve, 1500))
		}
	}
	const shutDown = async () => {
		if (props.kind === 'vm') await mutate('machines.stop', {id: props.id})
		else await mutate('containers.stop', {name: props.name, ...(guestHost !== 'server' ? {hostId: guestHost} : {})})
		await waitUntilStopped()
	}
	if (!props.embedded && !props.open) return null
	const body = (
			<div style={{padding: props.embedded ? '4px 0 8px' : '4px 16px 24px', display: 'grid', gap: 14}}>
				<p className="muted sheet-drag">{gate.locked
					? `Putting ${props.name} back on this computer. This screen stays until that is confirmed.`
					: `Move ${props.name} to another computer. It keeps its name. Live pauses it, copies it, and starts it there. Offline copies it while it is shut down. You can leave this screen. Transfers shows how far along it is.`}</p>
				<div style={{display: 'flex', flexWrap: 'wrap', gap: 8}}>
					{destinations.map((host) => (
						<button key={host.id} type="button" className={host.id === hostId ? 'btn small primary' : 'btn small'} aria-pressed={host.id === hostId} disabled={gate.locked} onClick={() => {
								picked.current = true
								setHostId(host.id)
							}}>
							{host.name}
						</button>
					))}
				</div>
				{destinations.length === 0 && <p className="muted">There’s no other computer that can run this.</p>}
				{!walk.show && (
					<div style={{display: 'flex', gap: 8}}>
						<button type="button" className={mode === 'live' ? 'btn small primary' : 'btn small'} disabled={!data?.live.ok} title={liveReason} aria-pressed={mode === 'live'} onClick={() => setMode('live')}>
							Live
						</button>
						<button type="button" className={mode === 'offline' ? 'btn small primary' : 'btn small'} aria-pressed={mode === 'offline'} onClick={() => setMode('offline')}>
							Offline
						</button>
					</div>
				)}
				{!walk.show && !data?.live.ok && liveReason && <p className="muted">{liveReason}</p>}
				{warnings.map((warning) => (
					<p key={warning} className="muted">{warning}</p>
				))}
				{walk.show && walk.choices.map((item) => (
					<label key={item.id} style={{display: 'grid', gap: 4}}>
						<span>
							<input type="radio" name="move-storage" checked={walk.choice === item.id} disabled={gate.locked} onChange={() => setChoice(item.id)} /> {item.label}
						</span>
						{walk.choice === item.id && <span className="muted">{item.description}</span>}
					</label>
				))}
				{walk.instructions && <p className="muted">{walk.instructions}</p>}
				{walk.show && walk.paths.map((folder) => (
					<label key={folder.id} style={{display: 'grid', gap: 4}}>
						{folder.label}
						<input value={placed[folder.id] ?? ''} disabled={gate.locked} placeholder={folder.prompt === 'device' ? 'Device on the new computer' : 'Folder on the new computer'} onChange={(event) => setPlaced((current) => ({...current, [folder.id]: event.target.value}))} />
					</label>
				))}
				{walk.choice === 'copy' && (data?.storage?.rows ?? []).map((row) => row.bytes == null ? null : (
					<p key={`${row.id}-size`} className="muted">{formatMoveBytes(row.bytes)} on the old computer.{row.freeBytes == null ? '' : ` ${formatMoveBytes(row.freeBytes)} free on the new computer.`}</p>
				))}
				{walk.show && !walk.proceed && <p className="muted">{(data?.storage?.rows ?? []).find((row) => row.reason)?.reason || 'The move stays off until the new computer is ready.'}</p>}
				{walk.show && walk.stop && !guestStopped && (
					<button type="button" className="btn block" disabled={shutting} onClick={async () => {
						setShutting(true)
						try {
							if (listedState === 'running') await shutDown()
							else await waitUntilStopped()
						} catch (error) {
							toast(error instanceof Error ? error.message : 'The move has not started.', true)
						}
						setShutting(false)
					}}>
						{shutting || listedState === 'stopping' ? 'Shutting down…' : 'Shut down'}
					</button>
				)}
				{preview.error && <p className="error" role="alert">{(preview.error as Error).message}</p>}
				{showSetup && setupHost && (
					<ConnectorTask
						name={setupHost.name}
						url={containerSetupUrl(setupHost.id)}
						intro={`${setupHost.name} downloads the setup from this server and runs it. When it asks, type your password here. It goes only to that command, and it is not saved. Then move again.`}
						action="Set up"
						runningLabel="Setting up"
						icon="server"
						stale={`Update the connector on ${setupHost.name}, then try Set up again.`}
						onDone={() => setHandledFailure(move.failureCount)}
					/>
				)}
				{walk.show && (
					<button type="button" className="btn block" disabled={gate.locked} onClick={() => {
						const expected = {
							hostId: guestHost,
							paths: (data?.lent ?? []).filter((item) => item.kind !== 'usb').map((item) => item.path),
							devices: (data?.lent ?? []).filter((item) => item.kind === 'usb').map((item) => item.id),
						}
						setRestore({holding: true, ...expected})
						cancelMove.mutate(expected)
					}}>
						{gate.locked ? 'Putting it back…' : 'Cancel'}
					</button>
				)}
				<button type="button" className="btn primary block" disabled={!ready} onClick={async () => {
					const dest = destinations.find((h) => h.id === hostId)?.name || 'the other computer'
					const state = (await readState().catch(() => listedState)) ?? listedState
					const vmTimeout = vmTimeoutNow()
					const plan = offlineShutdownPlan(moving, state)
					const moved = `${props.name} will run on ${dest}. It is removed from this computer once the copy there is ready.`
					const ok = await confirm(plan === 'ask' ? {
						title: `${props.name} is running. Shut down now?`,
						body: `The move starts once it has shut down fully.${vmTimeout ? ` If it’s still on after ${vmTimeout === 600 ? '10' : '3'} minutes, it’s turned off.` : ''} ${moved}`,
						confirm: 'Shut down',
						danger: true,
						icon: 'power',
					} : {
						title: `Move ${props.name}?`,
						body: moved,
						confirm: 'Move',
						danger: true,
						icon: 'share',
					})
					if (!ok) return
					if (plan !== 'ready') {
						setShutting(true)
						try {
							if (plan === 'ask') await shutDown()
							else await waitUntilStopped()
						} catch (error) {
							toast(error instanceof Error ? error.message : 'The move has not started.', true)
							setShutting(false)
							return
						}
						setShutting(false)
					}
					move.mutate()
				}}>
					{shutting ? 'Shutting down…' : move.isPending ? 'Moving…' : 'Move to…'}
				</button>
			</div>
	)
	if (props.embedded) return body
	return (
		<Sheet open onClose={close} label={`Move ${props.name}`} tall>
			{body}
		</Sheet>
	)
}
