import {useState} from 'react'

import {useMachineAction, type MachineDetails} from './api'

export function MonitorPanel({d}: {d: MachineDetails}) {
	const action = useMachineAction()
	const [cmd, setCmd] = useState('info status')
	const [log, setLog] = useState<string[]>([])
	const send = () => {
		const c = cmd.trim()
		if (!c) return
		action.mutate(
			{path: 'machines.monitor', input: {id: d.id, command: c}},
			{onSuccess: (r) => setLog((l) => [...l.slice(-40), `# ${c}`, String((r as {output: string}).output).trimEnd()])},
		)
	}
	return (
		<div className="mx-panel">
			<p className="muted">
				QEMU’s monitor for {d.name}. Try <code>info status</code>, <code>info block</code>, <code>info network</code>, <code>info cpus</code>. Commands act on the running machine
				directly, so take care.
			</p>
			<pre className="mx-monitor" aria-live="polite">{log.join('\n') || 'Output appears here.'}</pre>
			<form
				className="mx-inline"
				onSubmit={(e) => {
					e.preventDefault()
					send()
				}}
			>
				<div className="field">
					<input className="mono" aria-label="QEMU monitor command" value={cmd} onChange={(e) => setCmd(e.target.value)} disabled={d.state !== 'running'} spellCheck={false} autoCapitalize="none" />
				</div>
				<button type="submit" className="btn small primary" disabled={d.state !== 'running' || action.isPending}>
					Send
				</button>
			</form>
			{d.state !== 'running' && <p className="muted mx-small">{d.name} isn’t online.</p>}
		</div>
	)
}
