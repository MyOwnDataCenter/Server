// Push to network, on a virtual machine's Options: publish this machine as a network boot image (or a
// new version of the image it already is), see how that's going, and open the network boot settings.
// The work is the same as Settings → Network boot → Publish a machine (omarchyd/netboot-images.mjs).
import type {CSSProperties} from 'react'
import {useMutation, useQueryClient} from '@tanstack/react-query'

import {mutate} from '../../api'
import {useUser} from '../../data'
import {openSettingsPage} from '../../desktop/settingsPage'
import {Icon} from '../../icons'
import {isOwner} from '../../isOwner'
import {IMAGES_KEY, netbootSummary, useNetboot, useNetbootImages, type NetbootImages} from '../../screens/NetBoot'
import {imageNameFor} from '../../screens/netbootName'
import {Group, Row, haptic, useConfirm, useToast} from '../../ui'

export function PushToNetwork({machine}: {machine: {id: string; name: string; state: string; hostId?: string | null}}) {
	const owner = isOwner(useUser().data)
	// Images are made from machines on this server only.
	const here = !machine.hostId || machine.hostId === 'server'
	const status = useNetboot(owner && here)
	const imgs = useNetbootImages(owner && here)
	const qc = useQueryClient()
	const toast = useToast()
	const confirm = useConfirm()
	const act = useMutation({
		mutationFn: (input: {machineId: string; imageId?: string; name?: string}) => mutate<NetbootImages>('netboot.publish', input),
		onSuccess: (data) => qc.setQueryData(IMAGES_KEY, data),
		onError: (e: Error) => toast(e.message, true),
	})
	if (!owner || !here) return null

	const images = imgs.data?.images ?? []
	const mine = images.find((i) => i.machineId === machine.id)
	const job = imgs.data?.job
	const jobRunning = Boolean(job && !job.done)
	const myJob = job && job.machineId === machine.id ? job : null
	const s = status.data
	const off = s ? !s.on : false

	const push = async () => {
		haptic(6)
		const name = mine ? mine.name : imageNameFor(machine.name, images.map((i) => i.name))
		const copy = machine.state === 'running' ? `${machine.name} shuts down while its disk is copied, then starts again.` : 'Its disk is copied as it is.'
		const ok = await confirm({
			title: mine ? `Push a new version of ${mine.name}?` : `Push ${machine.name} to the network?`,
			body: `${copy} Nothing inside it changes. ${
				mine
					? `Computers on your network get version ${mine.version + 1}. Computers running it from this server keep their own changes on the old version until you start them fresh.`
					: `It’s published as “${name}”: computers on your network can install it on their own disk, or run it from this server.`
			}${off ? ' Network boot is off: turn it on in its settings so computers can start from it.' : ''}`,
			confirm: mine ? 'Push update' : 'Push',
			icon: 'network',
		})
		if (!ok) return
		act.mutate(mine ? {machineId: machine.id, imageId: mine.id} : {machineId: machine.id, name})
	}

	const sub = myJob ? (myJob.error ?? myJob.message ?? '') : mine ? `Published as ${mine.name} · version ${mine.version}` : 'Computers on your network can install it or run it from this server'
	return (
		<Group title="Network boot" footer="Secure Boot has to be off on the computer that starts from it. Images are kept on this server; the machine itself isn’t changed.">
			<div className={`row static${myJob?.error ? ' update-error' : ''}`} role={myJob ? (myJob.error ? 'alert' : 'status') : undefined}>
				<span className="row-ico" style={{'--c': myJob?.error ? 'var(--red)' : 'var(--teal)'} as CSSProperties}>
					{myJob && jobRunning ? <span className="spinner" /> : <Icon name={myJob?.error ? 'alert' : 'network'} size={19} />}
				</span>
				<span className="main">
					<b style={{fontWeight: 550}}>{myJob ? (myJob.error ? 'It wasn’t pushed' : jobRunning ? `Pushing ${myJob.name}` : `${myJob.name} is on the network`) : 'Push to network'}</b>
					<span>{sub}</span>
				</span>
				<button className="btn small" disabled={jobRunning || act.isPending || !imgs.data || machine.state === 'error'} onClick={push} title={jobRunning && !myJob ? 'Another image is being published' : undefined}>
					{mine ? 'Push update' : 'Push'}
				</button>
			</div>
			<Row icon="settings" color="var(--fg)" label="Network boot settings" sub="Turn it on, pick images, choose computers" value={netbootSummary(s)} onClick={() => openSettingsPage('netboot')} />
		</Group>
	)
}
