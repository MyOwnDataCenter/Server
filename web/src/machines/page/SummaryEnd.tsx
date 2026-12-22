import {useState, type ReactNode} from 'react'
import {useQuery} from '@tanstack/react-query'

import {query} from '../../api'
import {useMachines, useUser} from '../../data'
import {hostedVms} from '../../fleet/hostedVms'
import {isOwner} from '../../isOwner'
import {ComputerLogs} from '../../screens/machineHost'
import {agentMay, type Agent} from '../../swarm/Swarm'
import {haptic, Row} from '../../ui'
import {HostStatus} from './HostStatus'
import {LogsCard} from './LogsCard'

export function coresLabel(cores: number | null | undefined): string {
	if (cores == null || !Number.isFinite(cores) || cores <= 0) return '–'
	const n = Math.round(cores)
	return `${n} ${n === 1 ? 'core' : 'cores'}`
}

export function loadLabel(load: number[] | null | undefined): ReactNode {
	if (!load?.length) return undefined
	return <b>{load.map((x) => (Number.isFinite(x) ? x.toFixed(2) : '–')).join(', ')}</b>
}

export function useGuestVirtualization(agent: Agent | undefined): string {
	const vmHost = useQuery({
		queryKey: ['swarm.vms.status', agent?.id, 'summary'],
		queryFn: () => query<{libvirt?: boolean; kvm?: boolean; libvirtVersion?: string | null; qemuVersion?: string | null}>('swarm.vms.status', {id: agent!.id}),
		enabled: agent != null && agent.online && agentMay(agent, 'vms'),
		staleTime: 60_000,
	})
	if (!agent) return 'Not available'
	if (vmHost.data?.libvirt) return `${vmHost.data.kvm ? 'KVM' : 'Software only (slow)'} · libvirt ${vmHost.data.libvirtVersion ?? '?'} · QEMU ${vmHost.data.qemuVersion ?? '?'}`
	if (agent.libvirt) return 'libvirt'
	return 'Not available'
}

export function useHostedMachineLabel(hostId: string): ReactNode {
	const list = useMachines().data ?? []
	const hosted = hostedVms(list, hostId)
	const running = hosted.filter((vm) => vm.state === 'running').length
	return <b>{`${running} of ${hosted.length} online`}</b>
}

export function ServicesSummaryRow({agent, onOpen}: {agent: Agent | undefined; onOpen: () => void}) {
	const ready = !!agent?.online && agentMay(agent, 'services')
	const sub = !agent
		? 'Install the connector to see services.'
		: !agent.online
			? 'Offline.'
			: agentMay(agent, 'services')
				? 'User services, failed system units, and containers'
				: agent.allowed.services
					? 'Switched off. Turn Services on under Manage.'
					: 'The connector was installed without Services.'
	return <Row icon="server" color="#6366f1" label="Services" sub={sub} onClick={ready ? () => (haptic(8), onOpen()) : undefined} disabled={!ready} />
}

export function ConnectorLogs({agent}: {agent: Agent | undefined}) {
	const owner = isOwner(useUser().data)
	const [open, setOpen] = useState(false)
	if (!owner) return null
	return (
		<LogsCard open={open} onToggle={() => setOpen((value) => !value)}>
			{!agent ? (
				<p className="quiet">Install the connector to read its logs.</p>
			) : !agent.online ? (
				<p className="quiet">Offline.</p>
			) : !agentMay(agent, 'manage') ? (
				<p className="quiet">Switched off. Turn Manage on under Manage.</p>
			) : (
				<ComputerLogs id={agent.id} enabled={open} />
			)}
		</LogsCard>
	)
}

export function SummaryEnd({cpu, load, virtualization, machines, services, logs}: {cpu: string; load?: ReactNode; virtualization: string; machines?: ReactNode; services?: ReactNode; logs?: ReactNode}) {
	return (
		<>
			<HostStatus cpu={cpu} load={load} virtualization={virtualization} machines={machines} />
			{services ? <div className="glass group machine-summary-card">{services}</div> : null}
			{logs}
		</>
	)
}
