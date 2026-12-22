import {useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {query} from '../../api'
import {nameProblemOf, TextField} from '../../containers/CreateContainerSheet'
import {bytes as containerBytes, useContainerAction, useContainers, type Backup as ContainerBackupRow, type Container} from '../../containers/containerModel'
import {SERVER_FLEET_ID} from '../../fleet/list'
import {bytes, useConfirm, useToast} from '../../ui'
import {useBackups, useMachineAction, useMachineDetails, when, type MachineDetails} from '../api'
import {backupListView} from '../backupList'
import {BackupsSection, containerBackupFooter, customizeOnDest, leftoverMoveStarted, PREVIOUS_OFFLINE, vmBackupDeleteBody, vmBackupFooter, type BackupDestination, type BackupNotice} from './BackupsSection'

type BackupPlaceStatus = {notice: BackupNotice; destOffline: boolean; hostGone?: boolean; previousOffline?: boolean; destinations: BackupDestination[]; customize: boolean; dest: string; destName?: string; previous: string | null}

export function GuestBackup({id, hostId}: {id: string; hostId?: string}) {
	const details = useMachineDetails(id)
	const d = details.data
	if (!d) return <div className="skeleton" style={{height: 88, borderRadius: 16}} />
	return <GuestBackupBody d={d} hostId={hostId} />
}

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

export function ContainerBackup({container, names}: {container: Pick<Container, 'name' | 'hostId' | 'job'>; names: string[]}) {
	const hostId = container.hostId && container.hostId !== SERVER_FLEET_ID ? container.hostId : undefined
	const host = hostId || 'server'
	const list = useQuery({
		queryKey: ['containers.backups', container.hostId, container.name],
		queryFn: () => query<ContainerBackupRow[]>('containers.backups', {name: container.name, ...(hostId ? {hostId} : {})}),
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

export function ListedContainerBackup({name, hostId}: {name: string; hostId?: string}) {
	const list = useContainers(true)
	const wanted = hostId && hostId !== SERVER_FLEET_ID ? hostId : undefined
	const rows = list.data ?? []
	const container = rows.find((row) => row.name === name && (wanted ? row.hostId === wanted : !row.hostId || row.hostId === SERVER_FLEET_ID))
	if (!container) {
		if (list.isLoading) return <div className="skeleton" style={{height: 88, borderRadius: 16}} />
		return <ContainerBackup container={{name, hostId: wanted, job: null}} names={rows.filter((row) => (wanted ? row.hostId === wanted : !row.hostId || row.hostId === SERVER_FLEET_ID)).map((row) => row.name)} />
	}
	const names = rows.filter((row) => (container.hostId && container.hostId !== SERVER_FLEET_ID ? row.hostId === container.hostId : !row.hostId || row.hostId === SERVER_FLEET_ID)).map((row) => row.name)
	return <ContainerBackup container={container} names={names} />
}
