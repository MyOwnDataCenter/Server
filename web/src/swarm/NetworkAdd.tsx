import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'
import {useEffect, useId, useState} from 'react'

import {mutate, query} from '../api'
import {copyText} from '../clipboard'
import {Icon} from '../icons'
import {haptic, useConfirm, useToast} from '../ui'
import {ADD_DURATIONS, addPageUrls, generateJoinPassword, minutesLeft, type AddModeStatus} from './addMode'

type Agent = {id: string; name: string; online: boolean; enrolledAt: number}

export function NetworkAdd({allow, agents, onOpenComputer}: {allow: Record<string, boolean>; agents: readonly Agent[]; onOpenComputer: (id: string) => void}) {
	const uid = useId()
	const qc = useQueryClient()
	const toast = useToast()
	const confirm = useConfirm()
	const status = useQuery({queryKey: ['swarm.addMode.status'], queryFn: () => query<AddModeStatus>('swarm.addMode.status'), refetchInterval: 3000})
	const [password, setPassword] = useState(() => generateJoinPassword())
	const [show, setShow] = useState(true)
	const [minutes, setMinutes] = useState(60)
	const [max, setMax] = useState(25)
	const [now, setNow] = useState(Date.now())
	const [copied, setCopied] = useState('')
	useEffect(() => {
		const t = setInterval(() => setNow(Date.now()), 15_000)
		return () => clearInterval(t)
	}, [])
	const start = useMutation({
		mutationFn: () => mutate<AddModeStatus>('swarm.addMode.start', {...allow, password, minutes, max}),
		onSuccess: (s) => (qc.setQueryData(['swarm.addMode.status'], s), haptic(10)),
		onError: (e) => toast((e as Error).message, true),
	})
	const stop = useMutation({
		mutationFn: () => mutate<AddModeStatus>('swarm.addMode.stop'),
		onSuccess: (s) => (qc.setQueryData(['swarm.addMode.status'], s), toast('Stopped taking computers')),
		onError: (e) => toast((e as Error).message, true),
	})
	const s = status.data
	const copy = async (text: string, what: string) => {
		if (await copyText(text)) {
			setCopied(what)
			haptic(8)
			setTimeout(() => setCopied(''), 2000)
		} else toast('Couldn’t copy. Select the text and copy it yourself.', true)
	}
	const urls = addPageUrls(location.hostname, s?.port ?? (Number(location.port) || 7780), s?.addresses ?? [])
	const joined = s?.startedAt ? agents.filter((a) => a.enrolledAt >= (s.startedAt ?? 0)) : []

	if (s?.open) {
		return (
			<div className="netadd">
				<div className="glass netadd-live">
					<span className="netadd-dot" aria-hidden="true" />
					<div>
						<b>Taking computers</b>
						<span className="muted">
							{s.joined ?? 0} of {s.max} joined · closes in {fmtMinutes(minutesLeft(s.expiresAt, now))}
						</span>
					</div>
				</div>
				<ol className="swarm-steps">
					<li>
						<b>On each computer, open this page</b>
						{urls.map((u) => (
							<span key={u} style={{display: 'flex', alignItems: 'center', gap: 8, marginTop: 6}}>
								<code className="swarm-cmd mono" style={{flex: 1, marginTop: 0}}>
									{u}
								</code>
								<button className="btn small" aria-label={`Copy ${u}`} onClick={() => copy(u, u)}>
									<Icon name={copied === u ? 'check' : 'copy'} size={15} />
								</button>
							</span>
						))}
						<span>The address this computer uses to reach the server: its home-network address, or the Tailscale one. Not your Cloud Connect address.</span>
					</li>
					<li>
						<b>Check the server ID matches</b>
						<span>
							The page shows <b className="mono">{s.serverId}</b>. If it shows anything else, that isn’t your server: don’t type the password.
						</span>
					</li>
					<li>
						<b>Type the password, then paste the command it gives</b>
						<span>Each computer gets its own command that works once, with the permissions you chose. It shows up below when it joins.</span>
					</li>
				</ol>
				{joined.length > 0 && (
					<div className="glass group" style={{marginTop: 14}}>
						{joined.map((a) => (
							<button key={a.id} className="row" onClick={() => onOpenComputer(a.id)}>
								<span className="row-icon" style={{background: a.online ? '#2fbf71' : '#8e8e93'}}>
									<Icon name="check" size={16} />
								</span>
								<span className="row-text">
									<span className="row-label">{a.name}</span>
									<span className="row-sub">{a.online ? 'Joined, online' : 'Joined'}</span>
								</span>
							</button>
						))}
					</div>
				)}
				<button
					className="btn danger"
					style={{width: '100%', marginTop: 18}}
					disabled={stop.isPending}
					onClick={async () => {
						if (await confirm({title: 'Stop taking computers?', body: 'The add page stops working, and install commands it handed out that weren’t used yet stop too. Computers that joined stay.', confirm: 'Stop', icon: 'stop'})) stop.mutate()
					}}
				>
					<Icon name="stop" size={18} /> Stop taking computers
				</button>
			</div>
		)
	}

	return (
		<div className="netadd">
			{s?.why && (
				<p className="muted" style={{fontSize: 13.5, margin: '0 4px 10px'}}>
					{s.why === 'full' ? `The last round filled up: ${s.joined} computers joined.` : 'The last round has closed.'}
				</p>
			)}
			<p className="muted" style={{fontSize: 14, margin: '0 4px 12px'}}>
				Computers on this network open a page on this server and type a password. Each one joins with the permissions above. Good for many computers at once.
			</p>
			<div className="glass group netadd-fields" style={{padding: '12px 14px', display: 'grid', gap: 12}}>
				<label className="field">
					<span>Password</span>
					<span style={{display: 'flex', gap: 8}}>
						<input
							className="mono"
							type={show ? 'text' : 'password'}
							value={password}
							onChange={(e) => setPassword(e.target.value)}
							autoComplete="off"
							spellCheck={false}
							minLength={8}
							maxLength={128}
							aria-describedby={`${uid}netadd-pass-note`}
							style={{flex: 1}}
						/>
						<button type="button" className="btn small" aria-label={show ? 'Hide the password' : 'Show the password'} onClick={() => setShow(!show)}>
							<Icon name="eye" size={15} />
						</button>
						<button type="button" className="btn small" onClick={() => (haptic(5), setPassword(generateJoinPassword()))}>
							New
						</button>
					</span>
					<small id={`${uid}netadd-pass-note`} className="muted">
						At least 8 characters. Not your sign-in password: this one only adds computers.
					</small>
				</label>
				<label className="field">
					<span>Open for</span>
					<select value={minutes} onChange={(e) => setMinutes(Number(e.target.value))}>
						{ADD_DURATIONS.map((d) => (
							<option key={d.minutes} value={d.minutes}>
								{d.label}
							</option>
						))}
					</select>
				</label>
				<label className="field">
					<span>Up to how many computers</span>
					<input type="number" inputMode="numeric" min={1} max={1000} value={max} onChange={(e) => setMax(Math.max(1, Math.min(1000, Math.round(Number(e.target.value) || 1))))} />
				</label>
			</div>
			<button className="btn primary" style={{width: '100%', marginTop: 18}} disabled={start.isPending || [...password].length < 8} onClick={() => start.mutate()}>
				{start.isPending ? <span className="spinner" /> : <Icon name="wifi" size={18} />} Start taking computers
			</button>
			<p className="muted" style={{fontSize: 12.5, margin: '10px 4px 0'}}>
				It stops by itself when the time is up or the count is reached, or when this server restarts. Only computers on this network or your tailnet can reach the page.
			</p>
		</div>
	)
}

const fmtMinutes = (m: number) => (m >= 120 ? `${Math.round(m / 60)} hours` : m >= 60 ? '1 hour' : `${m} min`)
