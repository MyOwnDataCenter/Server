import {mutate} from './api'
import {sendPower, type Confirm} from './sendPower'

export async function serverPower(kind: 'restart' | 'shutdown', confirm: Confirm, toast: (m: string, error?: boolean) => void) {
	const ok = await confirm({
		title: kind === 'restart' ? 'Restart your server?' : 'Shut down your server?',
		body:
			kind === 'restart'
				? 'All apps and machines stop, then come back once this server has restarted. This takes a few minutes.'
				: 'All apps and machines stop. You’ll need to turn the server back on yourself (for a VM, from its host).',
		confirm: kind === 'restart' ? 'Restart' : 'Shut down',
		danger: true,
		icon: kind === 'restart' ? 'restart' : 'power',
	})
	if (!ok) return
	await sendPower(kind, (flags) => mutate(`system.${kind}`, flags), confirm, toast, () => toast(kind === 'restart' ? 'Your server is restarting' : 'Your server is shutting down'))
}
