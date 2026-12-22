import {Row, duration} from '../ui'

export function MachineSeen({online, offline = !online, uptime, lastSeen}: {online: boolean; offline?: boolean; uptime?: number | null; lastSeen?: number | null}) {
	if (online) {
		if (uptime == null || !Number.isFinite(uptime)) return null
		return <Row icon="clock" color="#8e8e93" label="Up for" value={duration(uptime)} />
	}
	if (!offline || lastSeen == null || !Number.isFinite(lastSeen) || lastSeen <= 0) return null
	return <Row icon="clock" color="#8e8e93" label="Last seen" value={new Date(lastSeen).toLocaleString()} />
}
