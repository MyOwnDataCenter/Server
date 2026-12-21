// The controls for one Orchestrator row. Each one is the card already used on that machine.
import {lazy, Suspense, useEffect, useState} from 'react'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query, type Machine} from '../api'
import {type BackupStatus} from '../backups'
import {nameProblemOf, TextField} from '../containers/CreateContainerSheet'
import {bytes as containerBytes, useContainerAction, type Backup as ContainerBackup, type Container} from '../containers/containerModel'
import {connectorTaskUrl} from '../containers/setupTask'
import {Icon} from '../icons'
import {useBackups, useMachineAction, useMachineDetails, when, type MachineDetails} from '../machines/api'
import {backupListView} from '../machines/backupList'
import {BackupsSection, containerBackupFooter, customizeOnDest, leftoverMoveStarted, PREVIOUS_OFFLINE, vmBackupDeleteBody, vmBackupFooter, type BackupDestination, type BackupNotice} from '../machines/page/BackupsSection'
import {snapshotFootnote} from '../machines/page/sections'
import {SnapshotsSection} from '../machines/page/SnapshotsSection'
import {stopped} from '../machines/panelKit'
import {ConnectorTask} from '../swarm/ConnectorTask'
import {linuxConnectorOs} from '../swarm/guestLink'
import {AddComputer, agentMay, RemoveComputer, type Agent} from '../swarm/Swarm'
import {bytes, Field, haptic, useConfirm, useToast} from '../ui'
import type {OrchTab} from './orchestratorLogic'
import {MoveGuestSheet} from './MoveGuestSheet'
import {SERVER_FLEET_ID} from './list'

const ComputerBackups = lazy(() => import('../backups').then((m) => ({default: m.ComputerBackups})))
const TerminalTabs = lazy(() => import('../TerminalTabs').then((m) => ({default: m.TerminalTabs})))

export type OrchSubject =
	| {kind: 'server'; name: string}
	| {kind: 'computer'; agent: Agent}
	| {kind: 'guest'; machine: Machine; agent: Agent | null}
	| {kind: 'container'; container: Container; agent: Agent | null; names: string[]}

type InstallResult = {status: 'started' | 'needs-password' | 'needs-agent' | 'unsupported'; message?: string; taskId?: string}

function hostOf(hostId?: string) {
	return hostId && hostId !== SERVER_FLEET_ID ? {hostId} : {}
}

export function OrchAction({tab, subject, onClose}: {tab: Exclude<OrchTab, 'terminals'>; subject: OrchSubject; onClose?: () => void}) {
	if (tab === 'connector') return <ConnectorCard subject={subject} />
	if (tab === 'os') return <OsCard subject={subject} />
	if (tab === 'backup') return <BackupCard subject={subject} />
	if (tab === 'snapshot') return <SnapshotCard subject={subject} />
	if (tab === 'joined') return <JoinedCard subject={subject} onClose={onClose} />
	return <MoveCard subject={subject} />
}

function JoinedCard({subject, onClose}: {subject: OrchSubject; onClose?: () => void}) {
	if (subject.kind !== 'computer') return null
	return <RemoveComputer embedded a={subject.agent} onClose={onClose ?? (() => {})} />
}

function ConnectorCard({subject}: {subject: OrchSubject}) {
	const agent = subject.kind === 'server' ? null : subject.agent
	if (agent) return <ConnectorUpdate agent={agent} />
	if (subject.kind === 'guest') return <GuestInstall machine={subject.machine} />
	if (subject.kind === 'container') return <ContainerInstall container={subject.container} />
	return null
}

function ConnectorUpdate({agent}: {agent: Agent}) {
	const manage = agentMay(agent, 'manage')
	if (!agent.online) return <p className="muted">Offline.</p>
	if (!manage) return <p className="muted">Turn on Manage to update the connector.</p>
	return (
		<ConnectorTask
			name={agent.name}
			url={connectorTaskUrl(agent.id, 'connector')}
			intro={`${agent.name} downloads the connector from this server and replaces every file. When it asks, type your password here. It goes only to that command, and it is not saved.`}
			action="Update"
			runningLabel="Updating"
			stale={`Update the connector on ${agent.name}, then try again.`}
		/>
	)
}

function GuestInstall({machine}: {machine: Machine}) {
	const toast = useToast()
	const [busy, setBusy] = useState(false)
	const [askPassword, setAskPassword] = useState(false)
	const [sudoPassword, setSudoPassword] = useState('')
	const [enroll, setEnroll] = useState(false)
	const runInstall = (password?: string) => {
		haptic(6)
		setBusy(true)
		setAskPassword(false)
		const input = password ? {id: machine.id, sudoPassword: password} : {id: machine.id}
		void mutate<InstallResult>('machines.installConnector', input)
			.then((out) => {
				if (out.status === 'needs-agent') setEnroll(true)
				else if (out.status === 'needs-password') setAskPassword(true)
				else if (out.status === 'unsupported') toast(out.message ?? 'This operating system can’t run the connector.', true)
				setBusy(false)
			})
			.catch((e: Error) => {
				toast(e.message || 'Install failed', true)
				setBusy(false)
			})
	}
	if (!linuxConnectorOs(machine.osId)) return <p className="quiet">This operating system can’t run the connector. It runs on Linux with systemd or Alpine OpenRC.</p>
	if (enroll) return <AddComputer before={[]} onClose={() => setEnroll(false)} onJoined={() => setEnroll(false)} guest={{id: machine.id, name: machine.name, osId: machine.osId}} />
	return (
		<div style={{display: 'grid', gap: 10}}>
			<button type="button" className="btn primary" disabled={busy} onClick={() => runInstall()}>
				{busy ? <span className="spinner" /> : <Icon name="plus" size={18} />} Install connector
			</button>
			{askPassword && (
				<form
					onSubmit={(e) => {
						e.preventDefault()
						if (sudoPassword) runInstall(sudoPassword)
					}}
					style={{display: 'grid', gap: 8}}
				>
					<Field id={`orch-sudo-${machine.id}`} label="Password" type="password" autoComplete="current-password" value={sudoPassword} onChange={(e) => setSudoPassword(e.target.value)} />
					<button type="submit" className="btn primary" disabled={busy || !sudoPassword}>
						Install connector
					</button>
				</form>
			)}
		</div>
	)
}

function ContainerInstall({container}: {container: Container}) {
	const toast = useToast()
	const [busy, setBusy] = useState(false)
	const run = () => {
		haptic(6)
		setBusy(true)
		void mutate<{status: string; message?: string}>('containers.installConnector', {name: container.name, ...hostOf(container.hostId)})
			.then((out) => {
				if (out.status === 'unsupported') toast(out.message ?? 'This operating system can’t run the connector.', true)
				setBusy(false)
			})
			.catch((e: Error) => {
				toast(e.message || 'Install failed', true)
				setBusy(false)
			})
	}
	useEffect(() => {
		if (container.job !== 'installing connector' && container.error && /connector/i.test(container.error)) setBusy(false)
	}, [container.error, container.job])
	if (!linuxConnectorOs(container.os)) return <p className="quiet">This operating system can’t run the connector. It runs on Linux with systemd or Alpine OpenRC.</p>
	return (
		<button type="button" className="btn primary" disabled={busy || container.job === 'installing connector'} onClick={run}>
			{busy || container.job === 'installing connector' ? <span className="spinner" /> : 'Install connector'}
		</button>
	)
}

function OsCard({subject}: {subject: OrchSubject}) {
	const agent = subject.kind === 'server' ? null : subject.agent
	const [term, setTerm] = useState(false)
	const info = agent?.info
	if (!agent || !info?.updateCommand) return <p className="muted">No operating-system update is offered here.</p>
	const command = info.updateCommand
	const windows = info.osId === 'windows'
	if (!agent.online) return <p className="muted">Offline.</p>
	if (windows) {
		const granted = agentMay(agent, 'terminal')
		return (
			<div style={{display: 'grid', gap: 8}}>
				<p className="muted">Opens a terminal with {command} ready. You press Enter.</p>
				{granted && (
					<button type="button" className="btn primary" onClick={() => setTerm(true)}>
						<Icon name="terminal" size={16} /> Open terminal
					</button>
				)}
				{term && granted && (
					<Suspense fallback={<div className="tm-wait"><span className="spinner" aria-label="Opening terminal" /></div>}>
						<TerminalTabs inline agent={{id: agent.id, name: agent.name}} input={command} onClose={() => setTerm(false)} />
					</Suspense>
				)}
			</div>
		)
	}
	if (!agentMay(agent, 'manage')) return <p className="muted">Turn on Manage to update {agent.name}.</p>
	return (
		<ConnectorTask
			name={agent.name}
			url={connectorTaskUrl(agent.id, 'update')}
			intro={`${agent.name} runs its update. When it asks, type your password here. It goes only to that command, and it is not saved.`}
			action="Update"
			runningLabel="Updating"
		/>
	)
}

function BackupCard({subject}: {subject: OrchSubject}) {
	if (subject.kind === 'server') return <ServerBackup />
	if (subject.kind === 'computer') {
		return (
			<Suspense fallback={<div className="skeleton" style={{height: 180, borderRadius: 16}} />}>
				<ComputerBackups id={subject.agent.id} name={subject.agent.name} onClose={() => {}} chrome="bare" />
			</Suspense>
		)
	}
	if (subject.kind === 'guest') return <GuestBackup id={subject.machine.id} hostId={subject.machine.hostId} />
	return <ContainerBackup container={subject.container} names={subject.names} />
}

function ServerBackup() {
	const qc = useQueryClient()
	const toast = useToast()
	const status = useQuery({queryKey: ['backups.status'], queryFn: () => query<BackupStatus>('backups.status'), retry: false, refetchInterval: (s) => (s.state.data?.running ? 1500 : 20_000)})
	const save = useMutation({
		mutationFn: () => mutate('backups.runNow'),
		onSuccess: () => toast('Backup started'),
		onError: (e: Error) => toast(e.message, true),
		onSettled: () => qc.invalidateQueries({queryKey: ['backups.status']}),
	})
	if (status.isLoading) return <div className="skeleton" style={{height: 48, borderRadius: 12}} />
	if (!status.data?.configured) return <p className="muted">Backups are not set up yet.</p>
	return (
		<button type="button" className="btn primary" disabled={!!status.data.running || save.isPending} onClick={() => save.mutate()}>
			<Icon name="save" size={16} /> {status.data.running || save.isPending ? 'Backing up…' : 'Back up now'}
		</button>
	)
}

function GuestBackup({id, hostId}: {id: string; hostId?: string}) {
	const details = useMachineDetails(id)
	const d = details.data
	if (!d) return <div className="skeleton" style={{height: 88, borderRadius: 16}} />
	return <GuestBackupBody d={d} hostId={hostId} />
}

type BackupPlaceStatus = {notice: BackupNotice; destOffline: boolean; hostGone?: boolean; previousOffline?: boolean; destinations: BackupDestination[]; customize: boolean; dest: string; destName?: string; previous: string | null}

function GuestBackupBody({d, hostId}: {d: MachineDetails; hostId?: string}) {
	const action = useMachineAction()
	const confirm = useConfirm()
	const toast = useToast()
	const qc = useQueryClient()
	const backups = useBackups(d.id)
	const backupRows = backupListView(backups)
	const status = useQuery({queryKey: ['machines.backupStatus', d.id], queryFn: () => query<BackupPlaceStatus>('machines.backupStatus', {id: d.id}), refetchInterval: 15_000})
	const destOffline = status.data?.destOffline === true
	const hostGone = status.data?.hostGone === true
	const refreshPlace = () => {
		void qc.invalidateQueries({queryKey: ['machines.backupStatus', d.id]})
		void qc.invalidateQueries({queryKey: ['machines.backups', d.id]})
	}
	const running = d.tasks.find((t) => t.type === 'backup' && t.status === 'running')
	const restore = async (backupId: string, name: string) => {
		if (await confirm({title: 'Restore as a new machine?', body: `A new machine is made from this backup of ${name}. ${d.name} itself isn’t changed.`, confirm: 'Restore', icon: 'restore'}))
			action.mutate({path: 'machines.restoreBackup', input: {backupId}, done: 'Restoring as a new machine'})
	}
	const remove = async (backupId: string) => {
		if (await confirm({title: 'Delete this backup?', body: vmBackupDeleteBody({customize: status.data?.customize, dest: status.data?.dest, destName: status.data?.destName, destinations: status.data?.destinations}), confirm: 'Delete backup', danger: true, icon: 'trash'}))
			action.mutate({path: 'machines.deleteBackup', input: {backupId}, done: 'Backup deleted'})
	}
	return (
		<BackupsSection
			rows={(backups.data ?? []).map((b) => ({id: b.id, date: when(b.createdAt), size: bytes(b.sizeBytes), notes: b.notes, live: b.live}))}
			footer={vmBackupFooter({customize: status.data?.customize, dest: status.data?.dest, destName: status.data?.destName, destinations: status.data?.destinations})}
			askNotes
			notesHint={d.state === 'running' ? 'A running machine is backed up live: QEMU copies a consistent point in time while it keeps running.' : 'The disks are copied and compressed.'}
			disabled={!!running || action.isPending || d.state === 'error'}
			pending={action.isPending}
			running={running ? `Backing up… started ${when(running.startedAt)}` : undefined}
			loading={backupRows.loading}
			error={backupRows.error}
			empty={`No backups of ${d.name} yet.`}
			customize={status.data?.customize === true}
			dest={status.data?.dest}
			destName={status.data?.destName}
			destinations={status.data?.destinations}
			host={hostId || 'server'}
			notice={status.data?.notice}
			destOffline={destOffline}
			hostGone={status.data?.hostGone === true}
			previousOffline={status.data?.previousOffline === true}
			placePending={action.isPending || !status.data}
			onCustomize={(customize) => action.mutate({path: 'machines.setBackupPlace', input: {id: d.id, customize, dest: customize ? customizeOnDest(status.data?.dest, status.data?.destinations) : 'server'}}, {onSuccess: refreshPlace})}
			onDest={(dest) => action.mutate({path: 'machines.setBackupPlace', input: {id: d.id, customize: true, dest}}, {onSuccess: refreshPlace})}
			onPlace={(place, dest) => {
				if (place === 'other' && !dest) return
				action.mutate({path: 'machines.setBackupPlace', input: {id: d.id, customize: place !== 'host', dest: dest || (place === 'system' ? 'system' : hostId || 'server')}}, {onSuccess: refreshPlace})
			}}
			onMove={() =>
				action.mutate(
					{path: 'machines.movePreviousBackups', input: {id: d.id}},
					{
						onSuccess: (result) => {
							if (leftoverMoveStarted(result)) toast('Moving previous backups')
							else toast(PREVIOUS_OFFLINE, true)
							refreshPlace()
						},
					},
				)
			}
			onBackup={(notes) =>
				new Promise<void>((resolve, reject) => {
					action.mutate({path: 'machines.backup', input: {id: d.id, notes}, done: 'Backup started'}, {onSuccess: () => resolve(), onError: () => reject(new Error('backup failed'))})
				})
			}
			onRestore={(backupId) => {
				if (hostGone) return
				const row = (backups.data ?? []).find((b) => b.id === backupId)
				if (row) void restore(row.id, row.name)
			}}
			onDelete={(backupId) => void remove(backupId)}
		/>
	)
}

function ContainerBackup({container, names}: {container: Container; names: string[]}) {
	const hostId = container.hostId && container.hostId !== SERVER_FLEET_ID ? container.hostId : undefined
	const host = hostId || 'server'
	const list = useQuery({
		queryKey: ['containers.backups', container.hostId, container.name],
		queryFn: () => query<ContainerBackup[]>('containers.backups', {name: container.name, ...(hostId ? {hostId} : {})}),
		refetchInterval: container.job === 'backing up' ? 3000 : 15_000,
	})
	const status = useQuery({
		queryKey: ['containers.backupStatus', container.hostId, container.name],
		queryFn: () => query<BackupPlaceStatus>('containers.backupStatus', {name: container.name, ...(hostId ? {hostId} : {})}),
		refetchInterval: 15_000,
	})
	const action = useContainerAction()
	const confirm = useConfirm()
	const qc = useQueryClient()
	const destOffline = status.data?.destOffline === true
	const hostGone = status.data?.hostGone === true
	const [restoreAs, setRestoreAs] = useState<string | null>(null)
	const [as, setAs] = useState('')
	const busy = action.isPending || container.job != null
	const locked = busy || destOffline
	const toast = useToast()
	const refreshPlace = () => {
		void qc.invalidateQueries({queryKey: ['containers.backupStatus', container.hostId, container.name]})
		void qc.invalidateQueries({queryKey: ['containers.backups', container.hostId, container.name]})
	}
	return (
		<BackupsSection
			rows={(list.data ?? []).map((b) => ({id: b.file, date: new Date(b.createdAt).toLocaleString(), size: containerBytes(b.size)}))}
			footer={containerBackupFooter({customize: status.data?.customize, dest: status.data?.dest, destName: status.data?.destName, hostId, destinations: status.data?.destinations})}
			loading={list.isLoading}
			disabled={busy}
			pending={action.isPending}
			rowLocked={locked}
			running={container.job === 'backing up' ? 'Backing up…' : undefined}
			customize={status.data?.customize === true}
			dest={status.data?.dest}
			destName={status.data?.destName}
			destinations={status.data?.destinations}
			host={host}
			notice={status.data?.notice}
			destOffline={destOffline}
			hostGone={status.data?.hostGone === true}
			previousOffline={status.data?.previousOffline === true}
			placePending={action.isPending || !status.data}
			onCustomize={(customize) => action.mutate({path: 'containers.setBackupPlace', input: {name: container.name, ...(hostId ? {hostId} : {}), customize, dest: customize ? customizeOnDest(status.data?.dest || host, status.data?.destinations, host) : host}}, {onSuccess: refreshPlace})}
			onDest={(dest) => action.mutate({path: 'containers.setBackupPlace', input: {name: container.name, ...(hostId ? {hostId} : {}), customize: true, dest}}, {onSuccess: refreshPlace})}
			onPlace={(place, dest) => {
				if (place === 'other' && !dest) return
				action.mutate({path: 'containers.setBackupPlace', input: {name: container.name, ...(hostId ? {hostId} : {}), customize: place !== 'host', dest: dest || (place === 'system' ? 'system' : host)}}, {onSuccess: refreshPlace})
			}}
			onMove={() =>
				action.mutate(
					{path: 'containers.movePreviousBackups', input: {name: container.name, ...(hostId ? {hostId} : {})}},
					{
						onSuccess: (result) => {
							if (leftoverMoveStarted(result)) toast('Moving previous backups')
							else toast(PREVIOUS_OFFLINE, true)
							refreshPlace()
						},
					},
				)
			}
			onBackup={() => action.mutate({path: 'containers.backup', input: {name: container.name, ...(hostId ? {hostId} : {})}, done: `Backing up ${container.name}`})}
			onRestore={(id) => {
				if (hostGone) return
				setRestoreAs(id)
				setAs(`${container.name}-restored`)
			}}
			onDelete={(id) => void confirm({title: 'Delete this backup?', body: 'This can’t be undone.', confirm: 'Delete', danger: true, icon: 'alert'}).then((ok) => ok && action.mutate({path: 'containers.deleteBackup', input: {file: id, ...(hostId ? {hostId} : {})}, done: 'Backup deleted'}))}
			below={(row) =>
				hostGone ? null : restoreAs === row.id ? (
					<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, padding: '4px 12px 12px', alignItems: 'end'}}>
						<div style={{flex: '1 1 120px', minWidth: 0}}>
							<TextField id={`orch-as-${container.name}`} label="Restore as a new container named" value={as} onChange={(v) => setAs(v.toLowerCase())} hint={nameProblemOf(as, names)} />
						</div>
						<button type="button" className="btn small" disabled={!!nameProblemOf(as, names) || locked} onClick={() => action.mutate({path: 'containers.restoreBackup', input: {file: row.id, as, ...(hostId ? {hostId} : {})}, done: `Restoring as ${as}`}, {onSuccess: () => setRestoreAs(null)})}>
							Restore
						</button>
					</div>
				) : null
			}
		/>
	)
}

function SnapshotCard({subject}: {subject: OrchSubject}) {
	if (subject.kind === 'guest') return <GuestSnapshots id={subject.machine.id} />
	if (subject.kind === 'container') return <ContainerSnapshots container={subject.container} />
	return null
}

function GuestSnapshots({id}: {id: string}) {
	const details = useMachineDetails(id)
	if (!details.data) return <div className="skeleton" style={{height: 88, borderRadius: 16}} />
	return <GuestSnapshotsBody d={details.data} />
}

function GuestSnapshotsBody({d}: {d: MachineDetails}) {
	const action = useMachineAction()
	const confirm = useConfirm()
	const canChange = stopped(d) && d.state !== 'error'
	const restore = async (name: string) => {
		if (await confirm({title: `Go back to “${name}”?`, body: `${d.name}’s disks return to how they were then. Everything written since is lost. This can’t be undone.`, confirm: 'Restore', danger: true, icon: 'history'}))
			action.mutate({path: 'machines.revertSnapshot', input: {id: d.id, name}, done: `Back to ${name}`})
	}
	const remove = async (name: string) => {
		if (await confirm({title: `Delete snapshot “${name}”?`, body: 'The machine stays as it is now; you just can’t go back to this point any more.', confirm: 'Delete', danger: true, icon: 'trash'}))
			action.mutate({path: 'machines.deleteSnapshot', input: {id: d.id, name}, done: 'Snapshot deleted'})
	}
	return (
		<SnapshotsSection
			rows={[...d.snapshots].reverse().map((s) => ({name: s.name, date: when(s.createdAt), description: s.description}))}
			canChange={canChange}
			footnote={snapshotFootnote('vm')}
			blocked={`Shut down ${d.name} to take, restore or delete snapshots.`}
			empty="No snapshots yet. Take one before an upgrade or a risky change."
			withDescription
			currentMarker
			pending={action.isPending}
			nameValid={(name) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/.test(name)}
			nameHint="Letters, numbers, - _ ."
			onTake={({name, description}) =>
				new Promise<void>((resolve, reject) => {
					action.mutate({path: 'machines.snapshot', input: {id: d.id, name, description}, done: `Snapshot ${name} taken`}, {onSuccess: () => resolve(), onError: () => reject(new Error('snapshot failed'))})
				})
			}
			onRestore={(name) => void restore(name)}
			onDelete={(name) => void remove(name)}
		/>
	)
}

function ContainerSnapshots({container}: {container: Container}) {
	const action = useContainerAction()
	const confirm = useConfirm()
	const host = hostOf(container.hostId)
	const busy = action.isPending || container.job != null
	const run = (path: string, done: string, extra: Record<string, unknown>) => action.mutate({path, input: {name: container.name, ...host, ...extra}, done})
	return (
		<SnapshotsSection
			rows={container.snapshots.map((s) => ({name: s.name, date: s.createdAt ? new Date(s.createdAt).toLocaleString() : ''}))}
			canChange={!busy}
			footnote={null}
			pending={action.isPending}
			cleanName={(value) => value.replace(/[^A-Za-z0-9._-]/g, '')}
			nameValid={(value) => value.length > 0}
			onTake={({name: snapshot}) =>
				new Promise<void>((resolve, reject) => {
					action.mutate({path: 'containers.snapshot', input: {name: container.name, snapshot, ...host}, done: `Snapshot ${snapshot} taken`}, {onSuccess: () => resolve(), onError: () => reject(new Error('snapshot failed'))})
				})
			}
			onRestore={(snapshot) => void confirm({title: `Go back to ${snapshot}?`, body: `${container.name} returns to how it was when this snapshot was taken. Changes since then are lost.`, confirm: 'Restore', danger: true, icon: 'restart'}).then((ok) => ok && run('containers.restoreSnapshot', `${container.name} is back at ${snapshot}`, {snapshot}))}
			onDelete={(snapshot) => void confirm({title: `Delete snapshot ${snapshot}?`, body: 'This can’t be undone.', confirm: 'Delete', danger: true, icon: 'alert'}).then((ok) => ok && run('containers.deleteSnapshot', 'Snapshot deleted', {snapshot}))}
		/>
	)
}

function MoveCard({subject}: {subject: OrchSubject}) {
	if (subject.kind === 'guest') {
		return <MoveGuestSheet embedded open onClose={() => {}} kind="vm" id={subject.machine.id} name={subject.machine.name} currentHostId={subject.machine.hostId || SERVER_FLEET_ID} />
	}
	if (subject.kind === 'container') {
		return <MoveGuestSheet embedded open onClose={() => {}} kind="container" name={subject.container.name} currentHostId={subject.container.hostId || SERVER_FLEET_ID} />
	}
	return null
}
