import {useEffect, useState} from 'react'

import {Icon} from '../icons'
import {useMachineAction, type MachineDetails} from './api'
import {Field, PendingBanner} from './panelKit'

export function CloudInitPanel({d}: {d: MachineDetails}) {
	const action = useMachineAction()
	const c = d.cloudInit
	const [username, setUsername] = useState(c?.username ?? '')
	const [hostname, setHostname] = useState(c?.hostname ?? '')
	const [keys, setKeys] = useState((c?.sshKeys ?? []).join('\n'))
	const [password, setPassword] = useState('')
	useEffect(() => {
		setUsername(c?.username ?? '')
		setHostname(c?.hostname ?? '')
		setKeys((c?.sshKeys ?? []).join('\n'))
	}, [c?.username, c?.hostname, c?.sshKeys?.join('\n')])
	if (!c)
		return (
			<div className="mx-panel">
				<div className="mx-empty">
					<Icon name="key" size={28} />
					<b>No cloud-init drive</b>
					<span>Only machines made from a cloud image (Ubuntu, Debian, Fedora…) are set up by cloud-init. This one was installed from an ISO.</span>
				</div>
			</div>
		)
	const keyList = keys.split('\n').map((k) => k.trim()).filter(Boolean)
	const privateKey = /PRIVATE KEY/.test(keys)
	return (
		<div className="mx-panel">
			<PendingBanner d={d} />
			<p className="muted">Applied when {d.name} next starts. Only a hash of a new password is stored, never the password itself.</p>
			<div className="mx-form">
				<div className="mx-grid2">
					<Field label="User">
						<input className="mono" value={username} onChange={(e) => setUsername(e.target.value.toLowerCase().slice(0, 32))} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
					</Field>
					<Field label="Hostname">
						<input className="mono" value={hostname} onChange={(e) => setHostname(e.target.value.toLowerCase().slice(0, 63))} autoCapitalize="none" autoCorrect="off" spellCheck={false} />
					</Field>
				</div>
				<Field label="New password" hint="Leave empty to keep the current one.">
					<input type="password" autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} />
				</Field>
				<Field label="SSH public keys" hint="One per line, from your .pub file (e.g. ~/.ssh/id_ed25519.pub). Never paste a private key.">
					<textarea className="mono" rows={4} value={keys} onChange={(e) => setKeys(e.target.value)} placeholder="ssh-ed25519 AAAA… you@laptop" spellCheck={false} />
				</Field>
				{privateKey && <p className="mx-warn">That looks like a private key. Paste the public key (the .pub file) instead, and keep the private one to yourself.</p>}
				<div className="mx-actions">
					<button
						type="button"
						className="btn small primary"
						disabled={action.isPending || privateKey || !username}
						onClick={() =>
							action.mutate({path: 'machines.updateCloudInit', input: {id: d.id, username, hostname, sshKeys: keyList, ...(password ? {password} : {})}, done: 'Cloud-init updated for the next start'}, {onSuccess: () => setPassword('')})
						}
					>
						{action.isPending ? <><span className="spinner" /><span className="sr-only">Regenerate image</span></> : 'Regenerate image'}
					</button>
				</div>
			</div>
		</div>
	)
}
