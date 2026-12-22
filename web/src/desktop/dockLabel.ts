export function dockLabel(label: string, count: number, status?: 'running' | 'stopped' | 'busy', machine = false): string {
	const parts = [label]
	if (count > 0) parts.push(count === 1 ? '1 window open' : `${count} windows open`)
	if (status === 'stopped') parts.push('stopped')
	else if (status === 'busy') parts.push('busy')
	else if (status === 'running' && machine) parts.push('running')
	return parts.join(', ')
}
