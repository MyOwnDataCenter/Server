import {useEffect, useState, type FormEvent} from 'react'

import {copyText} from './clipboard'
import {Icon} from './icons'
import {allowList, claimServer, detectOs, type AddClaim} from './swarm/addMode'
import {connectorInstallCommand, connectorInstallCommandWindows} from './swarm/installCommand'

type Status = {open: boolean; serverId: string; name: string}

export function AddPage() {
	const [status, setStatus] = useState<Status | null>(null)
	const [statusError, setStatusError] = useState('')
	const [os, setOs] = useState<'windows' | 'unix'>(() => detectOs(navigator.userAgent))
	const [password, setPassword] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState('')
	const [claim, setClaim] = useState<AddClaim | null>(null)
	const [copied, setCopied] = useState(false)
	const [now, setNow] = useState(Date.now())

	useEffect(() => {
		document.title = 'Add this computer'
		fetch('/connector/add/status', {cache: 'no-store'})
			.then(async (r) => {
				if (!r.ok) throw new Error(r.status === 404 ? 'Open this page on the server’s home-network or Tailscale address, not through Cloud Connect.' : 'The server isn’t answering right now.')
				setStatus(await r.json())
			})
			.catch((e) => setStatusError((e as Error).message))
	}, [])
	useEffect(() => {
		if (!claim) return
		const t = setInterval(() => setNow(Date.now()), 1000)
		return () => clearInterval(t)
	}, [claim])

	const submit = async (e: FormEvent) => {
		e.preventDefault()
		if (!password) return setError('Type the password first.')
		setBusy(true)
		setError('')
		try {
			const r = await fetch('/connector/add/claim', {method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify({password})})
			const body = await r.json().catch(() => ({}))
			if (!r.ok) throw new Error(typeof body?.error === 'string' ? body.error : 'That didn’t work. Try again.')
			setClaim(body as AddClaim)
			setPassword('')
		} catch (err) {
			setError((err as Error).message)
		} finally {
			setBusy(false)
		}
	}

	const allow = allowList(claim?.abilities)
	const command = claim ? (os === 'windows' ? connectorInstallCommandWindows : connectorInstallCommand)({source: claim.source, server: claimServer(location.hostname, claim.port), ca: claim.ca, token: claim.token, allow}).command : ''
	const left = claim ? Math.max(0, Math.round((claim.expiresAt - now) / 1000)) : 0

	return (
		<main className="addpage">
			<div className="addpage-card glass">
				<span className="addpage-icon" aria-hidden="true">
					<Icon name="devices" size={30} />
				</span>
				<h1>Add this computer</h1>
				{statusError ? (
					<p className="addpage-error" role="alert">
						{statusError}
					</p>
				) : !status ? (
					<p className="muted">
						<span className="spinner" /> Checking the server…
					</p>
				) : (
					<>
						<p className="muted">
							to <b>{status.name}</b>
						</p>
						<div className="addpage-id">
							<span>Server ID</span>
							<b className="mono">{status.serverId}</b>
							<small className="muted">It should match the ID on the server’s screen. If it doesn’t, stop: this isn’t your server.</small>
						</div>
						{!status.open ? (
							<p className="addpage-error" role="alert">
								This server isn’t adding computers right now. On the server, open Machines, tap +, choose Add a computer, then Join from the network.
							</p>
						) : !claim ? (
							<form onSubmit={submit} noValidate>
								<div className="chips" role="radiogroup" aria-label="This computer runs">
									{(['windows', 'unix'] as const).map((o) => (
										<button key={o} type="button" role="radio" aria-checked={os === o} className={`chip${os === o ? ' on' : ''}`} onClick={() => setOs(o)}>
											{o === 'windows' ? 'Windows' : 'Linux or Mac'}
										</button>
									))}
								</div>
								<label className="field">
									<span>Password</span>
									<input
										type="password"
										autoComplete="off"
										autoFocus
										value={password}
										onChange={(e) => (setPassword(e.target.value), setError(''))}
										aria-invalid={!!error}
										aria-describedby={error ? 'addpage-err' : undefined}
									/>
								</label>
								{error && (
									<p id="addpage-err" className="addpage-error" role="alert">
										{error}
									</p>
								)}
								<button className="btn primary" type="submit" disabled={busy} style={{width: '100%', marginTop: 14}}>
									{busy ? <span className="spinner" /> : <Icon name="key" size={18} />} Get the install command
								</button>
							</form>
						) : (
							<ol className="swarm-steps">
								<li>
									<b>{os === 'windows' ? 'Open PowerShell on this computer' : 'Open a terminal on this computer'}</b>
									<span>
										{os === 'windows'
											? 'Start menu → type PowerShell → open it. Signed in as the person who uses this computer; no Administrator needed. It needs Python 3.8 or later, and offers to install it.'
											: 'Signed in as the person who uses this computer, not root (on a Mac: Terminal). It asks for your password only to install what it needs.'}
									</span>
								</li>
								<li>
									<b>Paste this and press Enter</b>
									<code className="swarm-cmd mono">{left ? command : 'This command has expired. Reload the page and type the password again.'}</code>
									{left > 0 && (
										<span style={{display: 'flex', alignItems: 'center', gap: 10, marginTop: 8}}>
											<button className="btn small primary" type="button" onClick={async () => (await copyText(command)) && (setCopied(true), setTimeout(() => setCopied(false), 2000))}>
												<Icon name={copied ? 'check' : 'copy'} size={15} /> {copied ? 'Copied' : 'Copy'}
											</button>
											<span className="muted" style={{fontSize: 12.5}}>
												Works once, for {Math.floor(left / 60)}:{String(left % 60).padStart(2, '0')}
											</span>
										</span>
									)}
								</li>
								<li>
									<b>Done</b>
									<span>When it finishes, this computer shows up on the server. You can close this page.</span>
								</li>
							</ol>
						)}
					</>
				)}
			</div>
		</main>
	)
}
