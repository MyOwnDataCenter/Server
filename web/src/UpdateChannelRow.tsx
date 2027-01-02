import {useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from './api'
import {Row, useConfirm, useToast} from './ui'
import {UPDATE_CHANNELS, channelConfirm, isUpdateChannel, type UpdateChannel} from './updateChannel'

export function UpdateChannelRow({disabled, onChanged}: {disabled?: boolean; onChanged?: () => void}) {
	const qc = useQueryClient()
	const confirm = useConfirm()
	const toast = useToast()
	const [busy, setBusy] = useState(false)
	const channel = useQuery({
		queryKey: ['system.getReleaseChannel'],
		queryFn: () => query<UpdateChannel | null>('system.getReleaseChannel'),
		staleTime: 60_000,
		retry: false,
	})
	const current = UPDATE_CHANNELS.find((c) => c.id === channel.data)
	if (channel.isError && !current) return <Row icon="download" color="var(--teal)" label="Update channel" sub="Couldn’t read the update channel" />
	if (!current) return null

	const pick = async (next: string) => {
		if (busy || !isUpdateChannel(next) || next === current.id) return
		if (!(await confirm({...channelConfirm(next), icon: 'update'}))) return
		setBusy(true)
		try {
			await mutate('system.setReleaseChannel', {channel: next})
			qc.setQueryData(['system.getReleaseChannel'], next)
			toast(UPDATE_CHANNELS.find((c) => c.id === next)!.done)
			onChanged?.()
			void qc.invalidateQueries({queryKey: ['system.installerStatus']})
			void qc.resetQueries({queryKey: ['system.checkUpdate']}).then(() => qc.invalidateQueries({queryKey: ['notifications.get']}))
		} catch (e) {
			toast((e as Error).message, true)
			void qc.invalidateQueries({queryKey: ['system.getReleaseChannel']})
		} finally {
			setBusy(false)
		}
	}

	return (
		<Row
			icon="download"
			color="var(--teal)"
			label="Update channel"
			sub={busy ? 'Saving…' : current.sub}
			trailing={
				<select className="field" aria-label="Update channel" disabled={disabled || busy} value={current.id} onChange={(e) => void pick(e.target.value)}>
					{UPDATE_CHANNELS.map((c) => (
						<option key={c.id} value={c.id}>
							{c.label}
						</option>
					))}
				</select>
			}
		/>
	)
}
