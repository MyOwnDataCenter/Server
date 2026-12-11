// A storage, folder-backup, or services drill opened as its own desktop window.
import {BackupsPage, ComputerBackups} from '../../backups'
import {StoragePage} from '../../screens/Storage'
import {AgentServices} from '../../swarm/AgentServices'
import {AgentExtraDisks, HostExtraDisks} from './liveBand'

export function SectionWindow({section, id, name, host, onClose}: {section: 'storage' | 'services' | 'backups'; id: string; name: string; host?: boolean; onClose: () => void}) {
	if (section === 'storage' && host) {
		return (
			<>
				<HostExtraDisks />
				<StoragePage target="host" />
			</>
		)
	}
	if (section === 'backups' && host) return <BackupsPage />
	if (section === 'services' && host) return <AgentServices api="server" name={name} onClose={onClose} chrome="page" />
	if (!id) return null
	if (section === 'storage') {
		return (
			<>
				<AgentExtraDisks id={id} />
				<StoragePage target={{agentId: id, name}} />
			</>
		)
	}
	if (section === 'backups') return <ComputerBackups id={id} name={name} onClose={onClose} chrome="page" />
	return <AgentServices id={id} name={name} onClose={onClose} chrome="page" />
}
