import {useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {sendPower} from '../sendPower'
import {Row, Switch, useConfirm, useToast} from '../ui'

type Tiny = {available: boolean; running: boolean; next: boolean}

export function TinyRow() {
	const qc = useQueryClient()
	const confirm = useConfirm()
	const toast = useToast()
	const [busy, setBusy] = useState(false)
	const tiny = useQuery({queryKey: ['system.tiny'], queryFn: () => query<Tiny>('system.tiny'), retry: false}).data
	if (!tiny?.available) return null

	const change = async (on: boolean) => {
		if (tiny.running !== on) {
			const ok = await confirm({
				title: on ? 'Turn on Tiny and restart?' : 'Turn off Tiny and restart?',
				body: on
					? 'All apps and machines stop, then come back once this server has restarted. Its desktop comes back without the Omarchy bar, notifications, plugins and apps that need X11. Your files stay as they are.'
					: 'All apps and machines stop, then come back once this server has restarted, with the full Omarchy desktop.',
				confirm: 'Restart',
				danger: true,
				icon: 'restart',
			})
			if (!ok) return
		}
		setBusy(true)
		try {
			await sendPower(
				'restart',
				(flags) => mutate<{restarting: boolean}>('system.setTiny', {...flags, on}),
				confirm,
				toast,
				(r) => toast(r.restarting ? 'Your server is restarting' : on ? 'Tiny stays on after a restart' : 'The full desktop stays on after a restart'),
			)
		} finally {
			setBusy(false)
			void qc.invalidateQueries({queryKey: ['system.tiny']})
			void qc.invalidateQueries({queryKey: ['omarchy.plugins']})
		}
	}
	const sub = tiny.running === tiny.next ? 'Uses less memory' : tiny.next ? 'On after a restart' : 'Off after a restart'
	return <Row icon="memory" color="var(--teal)" label="Tiny desktop" sub={sub} trailing={<Switch on={tiny.next} disabled={busy} onChange={(on) => void change(on)} label="Tiny desktop" />} />
}
