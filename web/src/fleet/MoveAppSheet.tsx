import {useEffect, useMemo, useState} from 'react'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query, type UserApp} from '../api'
import {useBootstrap, useMachines} from '../data'
import {connectorTaskUrl, serverRuntimeTaskUrl} from '../containers/setupTask'
import {isContainerAgent} from '../swarm/guestLink'
import {ConnectorTask} from '../swarm/ConnectorTask'
import {useSwarm} from '../swarm/Swarm'
import {Sheet, useConfirm, useToast} from '../ui'
import {computerInstallInput, guestInstallInput, installTargets} from './installTargets'
import type {MovePreview} from './moveGuest'
import {formatMoveBytes, moveWalk, restoreGate, type WalkChoice} from './moveWalk'

export function MoveAppSheet({app, onClose}: {app: UserApp; onClose: () => void}) {
	const swarm = useSwarm()
	const machines = useMachines()
	const boot = useBootstrap()
	const toast = useToast()
	const confirm = useConfirm()
	const qc = useQueryClient()
	const [hostId, setHostId] = useState<string | null>(null)
	const [choice, setChoice] = useState<WalkChoice | null>(null)
	const [placed, setPlaced] = useState<Record<string, string>>({})
	const [allowed, setAllowed] = useState(false)
	const [restore, setRestore] = useState<{holding?: boolean; ok?: boolean; libraries?: Record<string, string>}>({})
	const name = app.name ?? app.id
	const fromHostId = app.computerId || 'server'
	const destinations = useMemo(() => {
		const agents = swarm.data ?? []
		const targets = installTargets({
			serverName: boot.server?.device || 'This server',
			computers: agents.filter((agent) => !agent.guestOf && !isContainerAgent(agent)).map(computerInstallInput),
			guests: (machines.data ?? []).map((machine) => guestInstallInput({id: machine.id, name: machine.name, state: machine.state, connector: agents.some((agent) => agent.guestOf === machine.id && agent.online)})),
		})
		return targets.filter((target) => {
			if (target.id === 'server') return fromHostId !== 'server'
			if (fromHostId === target.id) return false
			return !agents.some((agent) => agent.id === fromHostId && agent.guestOf === target.id)
		})
	}, [swarm.data, machines.data, boot.server?.device, fromHostId])
	useEffect(() => {
		setHostId((current) => (current && destinations.some((host) => host.id === current) ? current : (destinations[0]?.id ?? null)))
	}, [destinations])
	useEffect(() => {
		setChoice(null)
		setPlaced({})
		setAllowed(false)
	}, [hostId])
	const selected = choice ?? 'relocate'
	const preview = useQuery({
		queryKey: ['apps.movePreview', app.id, fromHostId, hostId, selected, placed],
		enabled: !!hostId,
		queryFn: () => query<MovePreview>('apps.movePreview', {appId: app.id, fromHostId, toHostId: hostId, choice: selected, destinations: placed}),
		refetchInterval: (query) => {
			const body = query.state.data
			if (!body?.lent?.length || selected === 'start' || body.storage?.ready) return false
			return 3000
		},
	})
	const data = preview.data ?? null
	const hostFiles = (data?.grants ?? []).find((item) => item.id === 'host-files')
	const needsHostFiles = !!hostFiles
	const move = useMutation({
		mutationFn: () => {
			if (!hostId) throw new Error('Choose a computer')
			return mutate('apps.move', {appId: app.id, fromHostId, toHostId: hostId, ...(data?.lent?.length ? {choice: selected, destinations: placed} : {}), ...(needsHostFiles ? {grant: ['host-files']} : {})})
		},
		onSuccess: () => {
			toast(`${name} moved`)
			qc.invalidateQueries({queryKey: ['apps.list']})
			onClose()
		},
		onError: (error: Error) => toast(error.message, true),
	})
	const cancelMove = useMutation({
		mutationFn: (libraries: Record<string, string>) => mutate<{ok?: boolean}>('apps.moveCancel', {appId: app.id, fromHostId, expected: {libraries}}),
		onSuccess: (back) => setRestore((current) => ({...current, holding: true, ok: back?.ok === true})),
		onError: () => setRestore((current) => ({...current, holding: true, ok: false})),
	})
	const gate = restoreGate(restore)
	useEffect(() => {
		if (!restore.holding || restore.ok === true) return
		const timer = window.setInterval(() => {
			if (!cancelMove.isPending) cancelMove.mutate(restore.libraries ?? data?.libraries ?? app.libraries ?? {})
		}, 3000)
		return () => window.clearInterval(timer)
	}, [restore.holding, restore.ok, restore.libraries, data?.libraries, app.libraries, cancelMove.isPending, cancelMove.mutate])
	const warnings = data?.offline.warnings ?? []
	const walk = moveWalk({kind: 'app', lent: data?.lent ?? [], choice, previewOk: !!data?.offline.ok && !preview.isFetching, storageReady: data?.storage?.ready === true, destinations: placed})
	useEffect(() => { setAllowed(false) }, [hostFiles?.what?.join('\0')])
	const setup = data?.setup ?? null
	const setupParts = (setup?.missing ?? []).map((id) => (id === 'podman' ? 'Podman' : id === 'compose' ? 'Compose' : '')).filter(Boolean)
	const setupLabel = setupParts.length < 2 ? (setupParts[0] ?? 'Podman') : `${setupParts[0]} and ${setupParts[1]}`
	const ready = !gate.locked && !!hostId && !move.isPending && (walk.show ? walk.proceed : !!data?.offline.ok && !preview.isFetching) && (!needsHostFiles || allowed)
	const close = () => { if (!gate.locked) onClose() }
	return (
		<Sheet open onClose={close} label={`Move ${name}`} tall>
			<div style={{padding: '4px 16px 24px', display: 'grid', gap: 14}}>
				<p className="muted sheet-drag">{gate.locked
					? `Putting ${name} back on this computer. This screen stays until that is confirmed.`
					: `Move ${name} to another computer. It stops, its data is copied, and it starts there. The old copy is removed once the new one is running. You can leave this screen. Transfers shows how far along it is.`}</p>
				<div style={{display: 'flex', flexWrap: 'wrap', gap: 8}}>
					{destinations.map((host) => (
						<button key={host.id} type="button" className={host.id === hostId ? 'btn small primary' : 'btn small'} aria-pressed={host.id === hostId} disabled={gate.locked} onClick={() => setHostId(host.id)}>
							{host.name}
						</button>
					))}
				</div>
				{destinations.length === 0 && <p className="muted">There’s no other computer that can run this.</p>}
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
				{needsHostFiles && (
					<label className="access-allow">
						<input type="checkbox" checked={allowed} disabled={gate.locked} onChange={(event) => setAllowed(event.target.checked)} />
						<span>Read and change folders on the server. {hostFiles?.what?.join(', ')}</span>
					</label>
				)}
				{preview.error && <p className="error" role="alert">{(preview.error as Error).message}</p>}
				{setup && (setup.kind === 'connector' || setup.kind === 'runtime') && (
					<ConnectorTask
						name={setup.name}
						url={setup.hostId === 'server' ? serverRuntimeTaskUrl() : connectorTaskUrl(setup.hostId, setup.kind === 'connector' ? 'connector' : 'app-runtime')}
						intro={setup.kind === 'connector'
							? `${setup.name} needs a connector update before an app can move there. When it asks, type your password here. It goes only to that command, and it is not saved. Then move again.`
							: `${setup.name} needs ${setupLabel} before ${name} can move there. It installs them. When it asks, type your password here. It goes only to that command, and it is not saved. Then move again.`}
						action={setup.kind === 'connector' ? 'Update connector' : `Install ${setupLabel}`}
						runningLabel={setup.kind === 'connector' ? 'Updating' : 'Installing'}
						icon={setup.kind === 'connector' ? 'update' : 'server'}
						stale={`Update the connector on ${setup.name}, then try again.`}
						onDone={() => {void preview.refetch()}}
					/>
				)}
				{walk.show && (
					<button type="button" className="btn block" disabled={gate.locked} onClick={() => { const libraries = data?.libraries ?? app.libraries ?? {}; setRestore({holding: true, libraries}); cancelMove.mutate(libraries) }}>
						{gate.locked ? 'Putting it back…' : 'Cancel'}
					</button>
				)}
				<button type="button" className="btn primary block" disabled={!ready} onClick={async () => {
					const dest = destinations.find((host) => host.id === hostId)?.name || 'the other computer'
					const ok = await confirm({
						title: `Move ${name}?`,
						body: `${name} will stop, then run on ${dest}. The old copy is removed once the new one is ready.`,
						confirm: 'Move',
						danger: true,
						icon: 'share',
					})
					if (ok) move.mutate()
				}}>
					{move.isPending ? 'Moving…' : 'Move to…'}
				</button>
			</div>
		</Sheet>
	)
}
