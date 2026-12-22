import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import {query} from './api'
import {Icon} from './icons'
import {openTerminalWith} from './terminalEvent'
import {Row, Sheet, SheetHeader, useToast} from './ui'

type InstallerStatus = {needed: boolean; reasons: string[]; command?: string}

export function ReinstallRow() {
	const status = useQuery({
		queryKey: ['system.installerStatus'],
		queryFn: () => query<InstallerStatus>('system.installerStatus'),
		staleTime: 60_000,
		retry: false,
	})
	const [open, setOpen] = useState(false)
	const toast = useToast()
	const command = status.data?.command
	const copy = async () => {
		if (!command) return
		try {
			await navigator.clipboard.writeText(command)
			toast('Copied')
		} catch {
			toast('Couldn’t copy. Select the command instead.')
		}
	}
	const close = () => setOpen(false)
	return (
		<>
			<Row icon="terminal" color="var(--peach)" label="Reinstall" sub={status.data?.needed ? 'The installer still needs to run' : 'The installer command, to copy'} onClick={() => setOpen(true)} />
			<Sheet open={open} onClose={close} label="Reinstall">
				<SheetHeader title="Reinstall" subtitle="The installer command" onClose={close} />
				<div className="screen installer-prompt">
					<p className="muted">Run this on the server when an update asks for the installer, or when that command was missed. Your apps, files, and accounts stay. This server restarts when it finishes. The password is asked in the terminal.</p>
					{command ? (
						<>
							<code className="installer-command" onClick={copy} title="Copy">
								{command}
							</code>
							<button type="button" className="btn primary block" onClick={copy}>
								<Icon name="copy" size={18} /> Copy command
							</button>
							<button type="button" className="btn block" onClick={() => openTerminalWith(command)}>
								<Icon name="terminal" size={18} /> Open in Terminal
							</button>
							<p className="muted">If a program is already running in the terminal, Open in Terminal types this into that program. Copy the command and paste it at a shell prompt.</p>
						</>
					) : status.isError || status.isSuccess ? (
						<p className="muted">The installer command couldn’t be read. Close this and try again.</p>
					) : (
						<p className="muted">Getting the installer command…</p>
					)}
				</div>
			</Sheet>
		</>
	)
}
