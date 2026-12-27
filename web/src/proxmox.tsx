// Settings › Move from Proxmox: connect over SSH, choose virtual machines and containers, watch them
// come across (omarchyd/proxmox.mjs).
import {useEffect, useState, type CSSProperties, type FormEvent} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from './api'
import {Icon, type IconName} from './icons'
import {mib} from './mib'
import {plural} from './plural'
import {Field, Group, Row, Segmented, Switch, haptic, useConfirm, useToast} from './ui'
import {formatBytes, formatTotalSize, isKeyChangedError, typedSshPort} from './unraidView'

type Vm = {vmid: string; name: string; state: string; cores: number; memoryMb: number; firmware: string; efi: {type: string} | null; disks: {key: string}[]; size: number; notes: string[]; problems: string[]; installed?: boolean}
type Ct = {vmid: string; name: string; state: string; cores: number; memoryMb: number; diskGiB: number; size: number; notes: string[]; problems: string[]}
type Scan = {node: string; version: string; vms: Vm[]; cts: Ct[]; elsewhere: {vmid: string; name: string; node: string; type: 'vm' | 'ct'}[]; freeBytes: number | null; at: number}
type Item = {key: string; kind: 'vm' | 'ct'; vmid: string; name: string; status: 'waiting' | 'running' | 'done' | 'failed' | 'skipped'; step?: string; progress?: number; error?: string; note?: string}
type Job = {id: string; startedAt: number; endedAt?: number; cancelled?: boolean; stopped?: string; items: Item[]}
type Status = {connected: {host: string; port: number; authMode: string; version: string; node: string; fingerprint: string | null} | null; scanned: boolean; job: Job | null}

const STATUS_ICON: Record<Item['status'], IconName> = {waiting: 'clock', running: 'clock', done: 'check', failed: 'alert', skipped: 'stop'}
const Check = ({on}: {on: boolean}) => <Icon name={on ? 'checked' : 'unchecked'} size={20} />
const flip = (set: Set<string>, update: (s: Set<string>) => void, id: string) => {
	haptic(4)
	const next = new Set(set)
	if (next.has(id)) next.delete(id)
	else next.add(id)
	update(next)
}

// Also opened as a sheet from Machines › Add (onClose): the same screen, closed instead of gone back from.
export function ProxmoxPage({onBack, onClose}: {onBack?: () => void; onClose?: () => void}) {
	const qc = useQueryClient()
	const status = useQuery({queryKey: ['proxmox.status'], queryFn: () => query<Status>('proxmox.status'), retry: false, refetchInterval: (q) => (q.state.data?.job && !q.state.data.job.endedAt ? 1500 : false)})
	const [scan, setScan] = useState<Scan | null>(null)
	const [scanning, setScanning] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const s = status.data
	const refresh = () => qc.invalidateQueries({queryKey: ['proxmox.status']})
	const look = async () => {
		if (scanning) return
		setScanning(true)
		setError(null)
		try {
			setScan(await mutate<Scan>('proxmox.scan'))
		} catch (e) {
			setError((e as Error).message)
		} finally {
			setScanning(false)
		}
	}
	// Connected but not looked yet (a page opened again): look.
	useEffect(() => {
		if (s?.connected && !scan && !scanning && !s.job) void look()
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [s?.connected?.host, s?.job?.id])
	const disconnect = async () => {
		await mutate('proxmox.disconnect').catch(() => {})
		setScan(null)
		setError(null)
		refresh()
	}
	const done = async () => {
		await mutate('proxmox.done').catch(() => {})
		setScan(null)
		await refresh()
		if (s?.connected) void look()
	}

	return (
		<div className="stagger">
			<div className="page-head" style={{margin: '6px 0 14px'}}>
				{onBack && (
					<button className="round-btn" aria-label="Back" onClick={onBack}>
						<Icon name="back" size={20} />
					</button>
				)}
				<h1 className="title" style={{flex: 1}}>
					Move from Proxmox
				</h1>
				{onClose && (
					<button className="round-btn" aria-label="Close" onClick={onClose}>
						<Icon name="close" size={18} stroke={2.2} />
					</button>
				)}
			</div>
			{status.isLoading ? (
				<div className="glass group">
					<div className="row static">
						<span className="spinner" />
					</div>
				</div>
			) : s?.job ? (
				<JobView job={s.job} onCancel={() => mutate('proxmox.cancel').then(refresh)} onDone={done} />
			) : !s?.connected ? (
				<ConnectCard onConnected={() => refresh().then(look)} />
			) : scan ? (
				<Choose
					scan={scan}
					host={s.connected.host}
					fingerprint={s.connected.fingerprint}
					onStart={async (input) => {
						await mutate('proxmox.start', input)
						await refresh()
					}}
					onLook={look}
					scanning={scanning}
					onDisconnect={disconnect}
				/>
			) : (
				<div className="glass group">
					<div className="row static">
						{scanning ? <span className="spinner" /> : <Icon name="alert" size={18} />}
						<span className="main">
							<b style={{fontWeight: 550}}>{scanning ? `Looking at ${s.connected.host}…` : (error ?? 'Not looked yet')}</b>
						</span>
						{!scanning && (
							<button className="btn small" onClick={look}>
								Look again
							</button>
						)}
					</div>
				</div>
			)}
		</div>
	)
}

function ConnectCard({onConnected}: {onConnected: () => void}) {
	const toast = useToast()
	const [host, setHost] = useState('')
	const [port, setPort] = useState('22')
	const [authMode, setAuthMode] = useState<'password' | 'key' | 'hostKey'>('password')
	const [password, setPassword] = useState('')
	const [privateKey, setPrivateKey] = useState('')
	const [passphrase, setPassphrase] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const canSubmit = !!host.trim() && (authMode === 'hostKey' || (authMode === 'password' ? !!password : !!privateKey.trim()))
	const go = async (e: FormEvent) => {
		e.preventDefault()
		setBusy(true)
		setError(null)
		try {
			const p = typedSshPort(port)
			await mutate('proxmox.connect', {host: host.trim(), ...(p !== 22 ? {port: p} : {}), authMode, ...(authMode === 'password' ? {password} : {}), ...(authMode === 'key' ? {privateKey, ...(passphrase ? {passphrase} : {})} : {})})
			setPassword('')
			setPrivateKey('')
			setPassphrase('')
			onConnected()
		} catch (err) {
			setError((err as Error).message)
		} finally {
			setBusy(false)
		}
	}
	const forget = async () => {
		try {
			const p = typedSshPort(port)
			await mutate('proxmox.forgetHost', {host: host.trim(), ...(p !== 22 ? {port: p} : {})})
			setError(null)
			toast('Forgot this server’s key. Connect again.')
		} catch (err) {
			setError((err as Error).message)
		}
	}
	return (
		<>
			<div className="glass empty bk-hero">
				<span className="big">
					<Icon name="move" size={30} />
				</span>
				<b>Bring your Proxmox guests over</b>
				<p className="muted" style={{margin: 0, fontSize: 14.5, lineHeight: 1.45}}>
					Virtual machines (their disks, settings and boot entries) and containers. Proxmox keeps them: a running VM is only shut down if you ask, and a running container is backed up while it runs unless you ask for it to be stopped first.
				</p>
			</div>
			<form onSubmit={go} style={{marginTop: 14}}>
				<Field id="pmx-host" label="Proxmox server" hint="Its name or address, like pve.local or 192.168.1.20. In a cluster, the node the guests are on." value={host} onChange={(e) => setHost(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} required />
				<Field id="pmx-port" label="SSH port" placeholder="22" value={port} onChange={(e) => setPort(e.target.value)} autoCapitalize="off" autoCorrect="off" />
				<div style={{marginBottom: 12}}>
					<Segmented<'password' | 'key' | 'hostKey'>
						label="Sign in with"
						value={authMode}
						onChange={setAuthMode}
						options={[
							{id: 'password', label: 'Password'},
							{id: 'key', label: 'SSH key'},
							{id: 'hostKey', label: 'Server key'},
						]}
					/>
				</div>
				{authMode === 'password' && (
					<Field id="pmx-pass" label="Root password" type="password" hint="root’s password on Proxmox (the one for its web page with Linux PAM). Used only while connected, never saved." value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="off" required />
				)}
				{authMode === 'key' && (
					<>
						<div className="field" style={{marginBottom: 10}}>
							<label htmlFor="pmx-key">SSH private key</label>
							<textarea
								id="pmx-key"
								rows={5}
								className="mono"
								style={{width: '100%', fontSize: 12, padding: 10, borderRadius: 10, background: 'var(--field-bg, rgba(127,127,127,0.12))', color: 'inherit', border: '1px solid var(--border, rgba(127,127,127,0.25))'}}
								placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
								value={privateKey}
								onChange={(e) => setPrivateKey(e.target.value)}
								required
							/>
							<span className="hint">Kept only while connected, then deleted.</span>
						</div>
						<Field id="pmx-passphrase" label="Key passphrase (optional)" type="password" value={passphrase} onChange={(e) => setPassphrase(e.target.value)} autoComplete="off" />
					</>
				)}
				{authMode === 'hostKey' && (
					<p className="muted" style={{fontSize: 13.5, margin: '4px 4px 12px'}}>
						Uses this server’s own SSH key. Its public key has to be in /root/.ssh/authorized_keys on Proxmox.
					</p>
				)}
				{error && (
					<div className="error" role="alert">
						<Icon name="alert" size={18} />
						{error}
					</div>
				)}
				{isKeyChangedError(error) && (
					<button type="button" className="btn block" onClick={forget} style={{marginBottom: 8}}>
						Forget this server’s key
					</button>
				)}
				<button className="btn block primary" disabled={busy || !canSubmit} style={{marginTop: 6}}>
					{busy && <span className="spinner" />}
					Connect
				</button>
			</form>
		</>
	)
}

function Choose({scan, host, fingerprint, scanning, onStart, onLook, onDisconnect}: {scan: Scan; host: string; fingerprint: string | null; scanning: boolean; onStart: (input: Record<string, unknown>) => Promise<void>; onLook: () => void; onDisconnect: () => void}) {
	const confirm = useConfirm()
	const [vms, setVms] = useState<Set<string>>(() => new Set())
	const [cts, setCts] = useState<Set<string>>(() => new Set())
	const [shutdownRunning, setShutdownRunning] = useState(false)
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState<string | null>(null)
	const chosenVms = scan.vms.filter((v) => vms.has(v.vmid))
	const chosenCts = scan.cts.filter((c) => cts.has(c.vmid))
	const runningVms = chosenVms.filter((v) => v.state === 'running')
	const runningCts = chosenCts.filter((c) => c.state === 'running')
	const total = [...chosenVms.map((v) => v.size), ...chosenCts.map((c) => c.size)]
	const need = total.reduce((n, x) => n + (x || 0), 0)
	const tight = scan.freeBytes !== null && need > scan.freeBytes
	const go = async () => {
		if (runningVms.length && !shutdownRunning) {
			setError(`${runningVms.map((v) => v.name).join(', ')} ${runningVms.length === 1 ? 'is' : 'are'} running on Proxmox. Shut ${runningVms.length === 1 ? 'it' : 'them'} down there first, or turn on Shut down running VMs.`)
			return
		}
		if (shutdownRunning && (runningVms.length || runningCts.length)) {
			const names = (list: {name: string}[]) => list.map((g) => g.name).join(', ')
			const parts = [
				runningVms.length ? `${names(runningVms)} ${runningVms.length === 1 ? 'is' : 'are'} shut down cleanly on Proxmox while ${runningVms.length === 1 ? 'its disks are' : 'their disks are'} copied, and left off.` : '',
				runningCts.length ? `${names(runningCts)} ${runningCts.length === 1 ? 'is' : 'are'} stopped on Proxmox while ${runningCts.length === 1 ? 'it is' : 'they are'} backed up, then started again.` : '',
			]
			const ok = await confirm({
				title: runningVms.length ? `Shut down ${plural(runningVms.length, 'VM')} on Proxmox?` : `Stop ${plural(runningCts.length, 'container')} on Proxmox for a moment?`,
				body: parts.filter(Boolean).join(' '),
				confirm: runningVms.length ? 'Shut down and move' : 'Stop and move',
				icon: 'power',
			})
			if (!ok) return
		}
		setBusy(true)
		setError(null)
		try {
			await onStart({vms: [...vms], cts: [...cts], shutdownRunning})
		} catch (e) {
			setError((e as Error).message)
		} finally {
			setBusy(false)
		}
	}
	const notes = (n: string[]) =>
		n.length > 0 && (
			<div className="row static bk-item">
				<Icon name="info" size={15} />
				<span className="main">
					<span>{n.join(' ')}</span>
				</span>
			</div>
		)
	return (
		<>
			<Group title={`Proxmox ${scan.version} · ${scan.node}`} footer={fingerprint ? `Its SSH key: ${fingerprint}` : undefined}>
				<Row icon="server" color="var(--orange, #f59e0b)" label={host} sub={`${plural(scan.vms.length, 'VM')}, ${plural(scan.cts.length, 'container')}`} trailing={<button className="btn small" disabled={scanning} onClick={onLook}>{scanning ? <span className="spinner" /> : 'Look again'}</button>} />
			</Group>
			{scan.vms.length > 0 && (
				<Group title="Virtual machines" footer="Their disks are copied over and they’re made here with the same cores, memory, firmware and boot entries. Proxmox keeps its copy.">
					{scan.vms.map((v) => (
						<div key={v.vmid}>
							<button type="button" className="row" style={{minHeight: 60}} disabled={!!v.installed || !!v.problems.length} role="checkbox" aria-checked={vms.has(v.vmid)} onClick={() => flip(vms, setVms, v.vmid)}>
								<span className="row-ico" style={{'--c': vms.has(v.vmid) ? 'var(--accent)' : '#8e8e93'} as CSSProperties}>
									<Check on={vms.has(v.vmid)} />
								</span>
								<span className="main">
									<b style={{fontWeight: 550}}>
										{v.name} <span className="muted">· {v.vmid}</span>
									</b>
									<span>{v.installed ? 'Already here' : (v.problems[0] ?? [plural(v.cores, 'core'), mib(v.memoryMb), formatBytes(v.size), v.firmware === 'efi' ? 'UEFI' : 'BIOS', v.state === 'running' ? (shutdownRunning ? 'running · will shut down' : 'running on Proxmox') : ''].filter(Boolean).join(' · '))}</span>
								</span>
							</button>
							{!v.problems.length && notes(v.notes)}
						</div>
					))}
				</Group>
			)}
			{scan.cts.length > 0 && (
				<Group title="Containers" footer="Each is backed up on Proxmox with vzdump while it runs, the backup is kept in Home/Proxmox, and a container is made from it with the same cores, memory and disk size.">
					{scan.cts.map((c) => (
						<div key={c.vmid}>
							<button type="button" className="row" style={{minHeight: 60}} disabled={!!c.problems.length} role="checkbox" aria-checked={cts.has(c.vmid)} onClick={() => flip(cts, setCts, c.vmid)}>
								<span className="row-ico" style={{'--c': cts.has(c.vmid) ? 'var(--accent)' : '#8e8e93'} as CSSProperties}>
									<Check on={cts.has(c.vmid)} />
								</span>
								<span className="main">
									<b style={{fontWeight: 550}}>
										{c.name} <span className="muted">· {c.vmid}</span>
									</b>
									<span>{c.problems[0] ?? [plural(c.cores, 'core'), mib(c.memoryMb), `${c.diskGiB} GB disk`, c.state].filter(Boolean).join(' · ')}</span>
								</span>
							</button>
							{!c.problems.length && notes(c.notes)}
						</div>
					))}
				</Group>
			)}
			{scan.elsewhere.length > 0 && (
				<Group title="On other nodes" footer="Connect to the node they’re on to bring these over.">
					{scan.elsewhere.map((x) => (
						<Row key={`${x.type}-${x.vmid}`} icon={x.type === 'vm' ? 'machine' : 'category'} color="#8e8e93" label={`${x.name || x.vmid} · ${x.vmid}`} sub={`On ${x.node}`} />
					))}
				</Group>
			)}
			{!scan.vms.length && !scan.cts.length && (
				<div className="glass empty">
					<b>No guests on {scan.node}</b>
				</div>
			)}
			<Group title="When moving">
				<Row icon="power" color="var(--orange, #f59e0b)" label="Shut down running VMs" sub="A clean shutdown on Proxmox before their disks are copied; they’re left off there. Running containers are stopped while they’re backed up, then started again." trailing={<Switch label="Shut down running VMs on Proxmox" on={shutdownRunning} onChange={setShutdownRunning} />} />
			</Group>
			{error && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{error}
				</div>
			)}
			{tight && (
				<p className="muted" role="alert" style={{margin: '0 4px 10px'}}>
					These need up to {formatBytes(need)} here and this server has {formatBytes(scan.freeBytes)} free. Empty space in their disks isn’t copied, so it may still fit.
				</p>
			)}
			<button className="btn block primary" disabled={busy || (!vms.size && !cts.size)} onClick={go}>
				{busy && <span className="spinner" />}
				{vms.size || cts.size ? `Move ${[chosenVms.length ? plural(chosenVms.length, 'VM') : '', chosenCts.length ? plural(chosenCts.length, 'container') : ''].filter(Boolean).join(' and ')} (${formatTotalSize(total)})` : 'Choose what to move'}
			</button>
			<button className="btn block" style={{marginTop: 8}} onClick={onDisconnect}>
				Disconnect
			</button>
		</>
	)
}

function JobView({job, onCancel, onDone}: {job: Job; onCancel: () => void; onDone: () => void}) {
	const running = !job.endedAt
	const failed = job.items.some((i) => i.status === 'failed')
	useEffect(() => {
		if (!running) haptic(failed ? [20, 40, 20] : 12)
	}, [running, failed])
	const heading = running ? 'Moving from Proxmox' : failed ? 'Some didn’t come over' : job.cancelled ? 'Stopped' : 'Everything came over'
	return (
		<>
			<div className="glass card bk-status">
				<div className="bk-status-line">
					{running ? (
						<span className="spinner" />
					) : (
						<span className="bk-dot" style={{'--c': failed ? 'var(--orange, #f59e0b)' : 'var(--green)'} as CSSProperties}>
							<Icon name={failed ? 'alert' : 'check'} size={16} />
						</span>
					)}
					<b>{heading}</b>
				</div>
				{job.stopped && (
					<p className="bk-err" role="alert">
						{job.stopped}
					</p>
				)}
				{running ? (
					<button className="btn" onClick={onCancel} disabled={job.cancelled}>
						{job.cancelled ? 'Stopping…' : 'Stop'}
					</button>
				) : (
					<button className="btn primary" onClick={onDone}>
						Done
					</button>
				)}
			</div>
			<Group title="Progress" footer={running ? 'You can leave this page: the move carries on.' : 'VMs are in Machines; containers are in Machines too, under containers.'}>
				{job.items.map((i) => (
					<div key={i.key}>
						<div className="row static" style={{minHeight: 60}}>
							<span className="row-ico" style={{'--c': i.status === 'done' ? 'var(--green)' : i.status === 'failed' ? 'var(--red)' : i.status === 'running' ? 'var(--accent)' : '#8e8e93'} as CSSProperties}>
								{i.status === 'running' ? <span className="spinner" /> : <Icon name={STATUS_ICON[i.status]} size={18} />}
							</span>
							<span className="main">
								<b style={{fontWeight: 550}}>
									{i.kind === 'vm' ? 'VM' : 'Container'} · {i.name}
								</b>
								<span>{i.status === 'running' ? `${i.step ?? 'Starting'}${i.progress ? ` · ${Math.round(i.progress * 100)}%` : ''}` : i.status === 'failed' ? i.error : i.status === 'done' ? 'Here' : i.status === 'skipped' ? 'Not moved' : 'Waiting'}</span>
							</span>
						</div>
						{i.note && i.status === 'done' && (
							<div className="row static bk-item">
								<Icon name="info" size={15} />
								<span className="main">
									<span>{i.note}</span>
								</span>
							</div>
						)}
					</div>
				))}
			</Group>
		</>
	)
}
