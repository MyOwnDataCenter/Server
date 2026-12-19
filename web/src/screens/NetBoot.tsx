// Network boot: computers on this network start from a menu of images this server lists, with no
// USB stick. omarchyd does the work (omarchyd/netboot.mjs); this page turns it on and off, picks the
// images, and says which computers may use it and what each one starts next.
import {useState, type CSSProperties} from 'react'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {useMachines} from '../data'
import {Icon} from '../icons'
export {imageNameFor} from './netbootName'
import {Field, Group, Row, Segmented, Sheet, SheetHeader, StatusPill, Switch, haptic, useConfirm, useToast, type StatusKind} from '../ui'

export type NetbootMachine = {mac: string; name: string; allowed: boolean; account: string | null; next: {pick: string; once: boolean} | null; lastBoot: {pick: string; at: number} | null; lastAsked: number | null}
export type NetbootStatus = {
	on: boolean
	running: boolean
	problem: null | {kind: 'ports' | 'busy' | 'download' | 'error'; message: string}
	imagesProblem: string | null
	addresses: string[]
	address: string | null
	chosenAddress: string | null
	catalog: {id: string; name: string; group: string; pcOnly: boolean}[]
	chosen: string[]
	defaultEntry: string
	timeoutSeconds: number
	timeouts: number[]
	who: 'chosen' | 'everyone'
	machines: NetbootMachine[]
	seen: {mac: string; arch: string; at: number}[]
	wake: boolean
}

export type NetbootImages = {
	images: {id: string; name: string; machineId: string | null; os: string; firmware: 'efi' | 'bios'; version: number; publishedAt: number; bytes: number}[]
	disks: {mac: string; imageId: string; version: number; behind: boolean; at: number; bytes: number}[]
	job: null | {machineId: string; imageId: string | null; name: string; phase: string; message?: string; done: boolean; error: string | null}
	saving?: null | {mac: string; imageId: string; name: string; phase: string; done: boolean; error: string | null}
	kept?: {files: number; bytes: number; downloading: number}
	serving: boolean
}

const KEY = ['netboot.status']
export const IMAGES_KEY = ['netboot.images']
const gb = (b: number) => (b >= 1e9 ? `${(b / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(b / 1e6))} MB`)
const ARCH: Record<string, string> = {bios: 'Older PC (BIOS)', uefi: 'PC (UEFI)', arm64: 'ARM computer', other: 'Not supported here'}
const wait = (s: number) => (s === 0 ? 'Wait for a choice' : s < 60 ? `${s} seconds` : `${s / 60} minute${s === 60 ? '' : 's'}`)

function ago(at: number | null | undefined) {
	if (!at) return ''
	const s = Math.max(0, Math.round((Date.now() - at) / 1000))
	if (s < 90) return 'just now'
	if (s < 3600) return `${Math.round(s / 60)} min ago`
	if (s < 86400) return `${Math.round(s / 3600)} h ago`
	return new Date(at).toLocaleDateString()
}

export function useNetboot(enabled = true) {
	return useQuery({queryKey: KEY, queryFn: () => query<NetbootStatus>('netboot.status'), enabled, refetchInterval: 10_000})
}

export function useNetbootImages(enabled = true) {
	return useQuery({queryKey: IMAGES_KEY, queryFn: () => query<NetbootImages>('netboot.images'), enabled, refetchInterval: (q) => ((q.state.data?.job && !q.state.data.job.done) || (q.state.data?.saving && !q.state.data.saving.done) ? 2_000 : 15_000)})
}

/** One line for the row that opens this page. */
export function netbootSummary(s?: NetbootStatus) {
	if (!s) return ''
	if (!s.on) return 'Off'
	if (s.problem) return 'Needs attention'
	return s.running ? 'On' : 'Starting'
}

export function NetBootPage({onBack}: {onBack?: () => void}) {
	const qc = useQueryClient()
	const toast = useToast()
	const confirm = useConfirm()
	const status = useNetboot()
	const s = status.data
	const imgs = useNetbootImages()
	const vms = useMachines()
	const [publishing, setPublishing] = useState<{imageId?: string} | null>(null)
	const [pubVm, setPubVm] = useState('')
	const [pubName, setPubName] = useState('')
	const [mac, setMac] = useState('')
	const [editing, setEditing] = useState<string | null>(null)
	const [name, setName] = useState('')
	const [accountFor, setAccountFor] = useState<{mac: string; username: string; password: string; adding: boolean} | null>(null)
	const act = useMutation({
		mutationFn: (a: {path: string; input?: unknown; done?: string}) => mutate<NetbootStatus | {ok: true}>(a.path, a.input),
		onSuccess: (data, a) => {
			if (data && 'catalog' in data) qc.setQueryData(KEY, data)
			if (a.done) toast(a.done)
		},
		onError: (e: Error) => toast(e.message, true),
	})
	const run = (path: string, input?: unknown, done?: string) => act.mutateAsync({path, input, done}).catch(() => null)

	const turnOn = async (allowPorts = false) => {
		const r = (await run('netboot.turnOn', {allowPorts})) as NetbootStatus | null
		if (r?.running) toast('Network boot is on')
		if (r?.problem?.kind === 'ports' && !allowPorts) {
			const ok = await confirm({
				title: 'Allow system ports?',
				body: 'Network boot answers on ports 67 (DHCP) and 69 (TFTP). Programs running as you can’t use ports below 1024 yet. Allowing it lets programs running as you use ports from 67 up, for the whole server, and it stays that way after you turn network boot off. Your router keeps handing out addresses: this server only answers computers asking to start from the network.',
				confirm: 'Allow',
				icon: 'network',
			})
			if (ok) await turnOn(true)
		}
	}
	const turnOff = () => run('netboot.turnOff', undefined, 'Network boot is off')
	const toggleImage = (id: string) => {
		if (!s) return
		haptic(5)
		const chosen = s.chosen.includes(id) ? s.chosen.filter((x) => x !== id) : [...s.chosen, id]
		run('netboot.settings', {chosen})
	}
	const addMachine = async () => {
		const typed = mac.trim()
		if (!typed) return
		setAccountFor({mac: typed, username: '', password: '', adding: true})
	}
	const saveAccount = async (withAccount: boolean) => {
		if (!accountFor) return
		const input = withAccount ? {mac: accountFor.mac, username: accountFor.username.trim(), password: accountFor.password} : {mac: accountFor.mac}
		const r = await run('netboot.setMachine', input, accountFor.adding ? 'Computer added' : 'Account saved')
		if (!r) return
		if (accountFor.adding) setMac('')
		setAccountFor(null)
	}
	const forget = async (m: NetbootMachine) => {
		const ok = await confirm({title: `Remove ${m.name || m.mac}?`, body: 'It stops being answered when it asks to start from the network, unless any computer may.', confirm: 'Remove', danger: true})
		if (ok) run('netboot.forgetMachine', {mac: m.mac}, 'Removed')
	}
	const startNext = async (m: NetbootMachine, pick: string) => {
		if (pick === '') return run('netboot.setMachine', {mac: m.mac, next: null}, 'It gets the menu again')
		return run('netboot.setMachine', {mac: m.mac, next: {pick, once: true}}, 'Set for its next start')
	}
	const wake = (m: NetbootMachine) => run('netboot.wake', {mac: m.mac}, 'Wake packet sent')
	const imagesAct = useMutation({
		mutationFn: (a: {path: string; input?: unknown; done?: string}) => mutate<NetbootImages>(a.path, a.input),
		onSuccess: (data, a) => {
			qc.setQueryData(IMAGES_KEY, data)
			qc.invalidateQueries({queryKey: KEY})
			if (a.done) toast(a.done)
		},
		onError: (e: Error) => toast(e.message, true),
	})
	const runImages = (path: string, input?: unknown, done?: string) => imagesAct.mutateAsync({path, input, done}).catch(() => null)
	const job = imgs.data?.job
	const jobRunning = Boolean(job && !job.done)
	const ownVms = (vms.data ?? []).filter((v) => !v.hostId || v.hostId === 'server')
	const openPublish = (imageId?: string) => {
		const img = imgs.data?.images.find((i) => i.id === imageId)
		setPubVm(img?.machineId ?? ownVms.find((v) => v.state === 'running')?.id ?? '')
		setPubName(img?.name ?? '')
		setPublishing({imageId})
	}
	const publish = async () => {
		const vm = ownVms.find((v) => v.id === pubVm)
		if (!vm) return
		const ok = await confirm({
			title: `Publish ${vm.name}?`,
			body: vm.state === 'running' ? `${vm.name} shuts down while its disk is copied, then starts again. Nothing inside it changes.` : `Its disk is copied as it is. Nothing inside it changes.`,
			confirm: 'Publish',
			icon: 'network',
		})
		if (!ok) return
		const r = await runImages('netboot.publish', {machineId: vm.id, imageId: publishing?.imageId, name: pubName.trim()})
		if (r) setPublishing(null)
	}
	const removeImage = async (img: NetbootImages['images'][number]) => {
		const users = (imgs.data?.disks ?? []).filter((d) => d.imageId === img.id).length
		const ok = await confirm({
			title: `Delete ${img.name}?`,
			body: users ? `${users} computer${users === 1 ? '' : 's'} run${users === 1 ? 's' : ''} it from this server. Their disks on this server, with everything changed on them, are deleted too. Computers it was installed on keep working.` : 'Computers it was installed on keep working. The machine it came from isn’t touched.',
			confirm: 'Delete',
			danger: true,
		})
		if (ok) runImages('netboot.removeImage', {imageId: img.id}, 'Image deleted')
	}
	const resetDisk = async (d: NetbootImages['disks'][number], label: string) => {
		const ok = await confirm({
			title: 'Start fresh?',
			body: `${label}’s disk on this server is deleted, with everything changed on it. Its next start from the server begins from the newest version of the image.`,
			confirm: 'Start fresh',
			danger: true,
		})
		if (ok) runImages('netboot.resetDisk', {mac: d.mac, imageId: d.imageId}, 'It starts fresh next time')
	}
	const [saveAs, setSaveAs] = useState<{d: NetbootImages['disks'][number]; label: string} | null>(null)
	const [saveName, setSaveName] = useState('')
	const openSave = (d: NetbootImages['disks'][number], label: string) => {
		const img = imgs.data?.images.find((i) => i.id === d.imageId)
		setSaveName(`${label}${img ? ` (${img.name})` : ''}`.slice(0, 64))
		setSaveAs({d, label})
	}
	const saveDisk = async () => {
		if (!saveAs) return
		const ok = await confirm({
			title: `Save ${saveAs.label} as a machine?`,
			body: `Shut ${saveAs.label} down first: its disk stops being shared while it’s copied, and a copy of a running system can be broken. It’s copied into a new machine on this server, “${saveName.trim()}”. ${saveAs.label} keeps its own disk here too.`,
			confirm: 'Save',
			icon: 'machine',
		})
		if (!ok) return
		const r = await runImages('netboot.saveDisk', {mac: saveAs.d.mac, imageId: saveAs.d.imageId, name: saveName.trim()})
		if (r) setSaveAs(null)
	}
	const clearKept = async () => {
		const ok = await confirm({title: 'Clear kept downloads?', body: 'The live images kept here are deleted. The next start of each downloads it again.', confirm: 'Clear', danger: true})
		if (ok) runImages('netboot.clearKept', undefined, 'Cleared')
	}
	const saving = imgs.data?.saving
	const ownPick = (pick: string) => {
		const m = /^(run|install):(.+)$/.exec(pick)
		const img = m && imgs.data?.images.find((i) => i.id === m[2])
		return img ? `${img.name} (${m[1] === 'run' ? 'from this server' : 'install'})` : null
	}
	const imageName = (id: string) => (id === 'local' ? 'Its own disk' : id === 'everything' ? 'Everything on netboot.xyz' : (ownPick(id) ?? s?.catalog.find((c) => c.id === id)?.name ?? id))

	const pill: {kind: StatusKind; label: string} | null = !s ? null : !s.on ? {kind: 'stopped', label: 'Off'} : s.problem ? {kind: 'error', label: 'Needs attention'} : s.running ? {kind: 'running', label: 'On'} : {kind: 'busy', label: 'Starting'}
	const groups = s ? [...new Set(s.catalog.map((c) => c.group))] : []
	const busy = act.isPending

	return (
		<div className="stagger netboot-page">
			<div className="page-head" style={{margin: '6px 0 14px'}}>
				{onBack && (
					<button className="round-btn" aria-label="Back" onClick={onBack}>
						<Icon name="back" size={20} />
					</button>
				)}
				<h1 className="title">Network boot</h1>
			</div>
			<p className="muted" style={{margin: '0 6px 14px'}}>
				Computers on your network can start from a menu of images on this server instead of a USB stick: install Linux, try one live, or run a disk tool. Your router keeps handing out addresses; this server only answers computers asking to start from the network. Live images download the first time they’re picked and are kept on this server for the next start. Other images download from their own projects each time, so the computer needs internet access.
			</p>

			{status.isError && (
				<div className="glass row static" role="alert">
					<Icon name="alert" size={20} /> <span>{(status.error as Error).message}</span>
				</div>
			)}
			{!s && status.isLoading && (
				<div className="glass row static">
					<span className="spinner" />
				</div>
			)}

			{s && (
				<>
					<Group title="Network boot" footer={s.running ? `Answering as ${s.chosenAddress ?? s.addresses.join(', ')}.` : undefined}>
						<Row
							icon="network"
							color="var(--accent)"
							label="Network boot"
							sub={pill ? <StatusPill kind={pill.kind} label={pill.label} /> : undefined}
							trailing={busy && !s.on ? <span className="spinner" /> : <Switch on={s.on} label="Network boot" disabled={busy} onChange={(v) => (v ? turnOn() : turnOff())} />}
						/>
						{s.on && s.problem && (
							<div className="row static update-error" role="alert">
								<span className="row-ico" style={{'--c': 'var(--red)'} as CSSProperties}>
									<Icon name="alert" size={19} />
								</span>
								<span className="main">
									<b style={{fontWeight: 600}}>{s.problem.kind === 'download' ? 'The start programs didn’t download' : 'Not answering yet'}</b>
									<span>{s.problem.message}</span>
								</span>
								<button className="btn small" disabled={busy} onClick={() => turnOn(false)}>
									{s.problem.kind === 'ports' ? 'Allow' : 'Try again'}
								</button>
							</div>
						)}
						{s.addresses.length > 1 && (
							<div className="row static" style={{justifyContent: 'space-between', gap: 12}}>
								<span className="main">
									<b style={{fontWeight: 550}}>Answer on</b>
									<span>This server is on more than one network</span>
								</span>
								<select aria-label="Answer on" disabled={busy} value={s.chosenAddress ?? ''} onChange={(e) => run('netboot.settings', {address: e.target.value || null})} style={{maxWidth: 190}}>
									<option value="">Every network</option>
									{s.addresses.map((a) => (
										<option key={a} value={a}>
											{a}
										</option>
									))}
								</select>
							</div>
						)}
					</Group>

					<Group
						title="Your images"
						footer={
							s.imagesProblem ??
							'Build a machine here the way you want it, then publish it. A computer on your network can install that exact system on its own disk (any operating system), or run it from this server (Linux: its changes are kept here, its own disk isn’t touched). Secure Boot has to be off on that computer.'
						}
					>
						{(imgs.data?.images ?? []).map((img) => {
							const users = (imgs.data?.disks ?? []).filter((d) => d.imageId === img.id)
							return (
								<div key={img.id} className="row static" style={{flexWrap: 'wrap', gap: 10, minHeight: 60}}>
									<span className="row-ico" style={{'--c': 'var(--accent)'} as CSSProperties}>
										<Icon name="disk" size={19} />
									</span>
									<span className="main" style={{minWidth: 150}}>
										<b style={{fontWeight: 550}}>{img.name}</b>
										<span>
											{img.os ? `${img.os} · ` : ''}version {img.version} · {gb(img.bytes)} · {img.firmware === 'bios' ? 'BIOS' : 'UEFI'}
										</span>
										{users.length > 0 && (
											<span>
												Runs on {users.length} computer{users.length === 1 ? '' : 's'} from this server
											</span>
										)}
									</span>
									<button className="btn small" disabled={jobRunning || imagesAct.isPending} onClick={() => openPublish(img.id)}>
										Update
									</button>
									<button className="round-btn" aria-label={`Delete ${img.name}`} disabled={jobRunning || imagesAct.isPending} onClick={() => removeImage(img)}>
										<Icon name="trash" size={16} />
									</button>
								</div>
							)
						})}
						{job && (
							<div className={`row static${job.error ? ' update-error' : ''}`} role={job.error ? 'alert' : 'status'}>
								<span className="row-ico" style={{'--c': job.error ? 'var(--red)' : 'var(--accent)'} as CSSProperties}>
									{jobRunning ? <span className="spinner" /> : <Icon name={job.error ? 'alert' : 'check'} size={18} />}
								</span>
								<span className="main">
									<b style={{fontWeight: 550}}>{job.error ? `${job.name} wasn’t published` : jobRunning ? `Publishing ${job.name}` : `${job.name} is published`}</b>
									<span>{job.error ?? job.message}</span>
								</span>
							</div>
						)}
						<button type="button" className="row" disabled={jobRunning} onClick={() => openPublish()}>
							<span className="row-ico" style={{'--c': 'var(--accent)'} as CSSProperties}>
								<Icon name="plus" size={18} />
							</span>
							<span className="main">
								<b style={{fontWeight: 550}}>Publish a machine</b>
							</span>
						</button>
					</Group>

					{groups.map((g) => (
						<Group key={g} title={g === 'Desktops' ? 'Images on the menu' : g} footer={g === groups[groups.length - 1] ? '“Everything on netboot.xyz” is always at the bottom of the menu, with hundreds more. Images marked PC start on 64-bit PCs only.' : undefined}>
							{s.catalog
								.filter((c) => c.group === g)
								.map((c) => (
									<button type="button" key={c.id} className="row" style={{minHeight: 50}} role="checkbox" aria-checked={s.chosen.includes(c.id)} disabled={busy} onClick={() => toggleImage(c.id)}>
										<span className="row-ico" style={{'--c': s.chosen.includes(c.id) ? 'var(--accent)' : '#8e8e93'} as CSSProperties}>
											<Icon name={s.chosen.includes(c.id) ? 'checked' : 'unchecked'} size={18} />
										</span>
										<span className="main">
											<b style={{fontWeight: 550}}>{c.name}</b>
										</span>
										{c.pcOnly && <span className="trail muted">PC</span>}
									</button>
								))}
						</Group>
					))}

					<Group title="When nobody picks" footer="A computer that always starts from the network first carries on after this wait, so keep it on its own disk unless you mean it.">
						<div className="row static" style={{justifyContent: 'space-between', gap: 12}}>
							<span className="main">
								<b style={{fontWeight: 550}}>Start</b>
							</span>
							<select aria-label="Start when nobody picks" disabled={busy} value={s.defaultEntry} onChange={(e) => run('netboot.settings', {defaultEntry: e.target.value})} style={{maxWidth: 210}}>
								<option value="local">Its own disk</option>
								{s.catalog
									.filter((c) => s.chosen.includes(c.id))
									.map((c) => (
										<option key={c.id} value={c.id}>
											{c.name}
										</option>
									))}
							</select>
						</div>
						<div className="row static" style={{justifyContent: 'space-between', gap: 12}}>
							<span className="main">
								<b style={{fontWeight: 550}}>After</b>
							</span>
							<select aria-label="Wait before starting" disabled={busy} value={s.timeoutSeconds} onChange={(e) => run('netboot.settings', {timeoutSeconds: Number(e.target.value)})} style={{maxWidth: 210}}>
								{s.timeouts.map((t) => (
									<option key={t} value={t}>
										{wait(t)}
									</option>
								))}
							</select>
						</div>
					</Group>

					<Group
						title="Computers"
						footer={
							s.who === 'everyone'
								? 'Any computer that asks to start from the network gets the menu. Computers you turned off here still don’t.'
								: 'Only the computers listed here get the menu. A computer that asks shows up below, ready to add.'
						}
					>
						<div className="row static">
							<Segmented
								label="Which computers can start from the network"
								value={s.who}
								options={[
									{id: 'chosen', label: 'Only these'},
									{id: 'everyone', label: 'Any computer'},
								]}
								onChange={(who) => run('netboot.settings', {who})}
							/>
						</div>
						{s.machines.map((m) => (
							<div key={m.mac} className="row static" style={{flexWrap: 'wrap', gap: 10, minHeight: 64}}>
								<span className="row-ico" style={{'--c': m.allowed ? 'var(--accent)' : '#8e8e93'} as CSSProperties}>
									<Icon name="machine" size={19} />
								</span>
								<span className="main" style={{minWidth: 150}}>
									{editing === m.mac ? (
										<Field
											label="Name"
											labelHidden
											value={name}
											maxLength={40}
											autoFocus
											onChange={(e) => setName(e.target.value)}
											onKeyDown={(e) => {
												if (e.key === 'Enter') (run('netboot.setMachine', {mac: m.mac, name}), setEditing(null))
												if (e.key === 'Escape') setEditing(null)
											}}
											onBlur={() => (run('netboot.setMachine', {mac: m.mac, name}), setEditing(null))}
										/>
									) : (
										<button type="button" className="link-btn" style={{textAlign: 'left'}} onClick={() => (setEditing(m.mac), setName(m.name))}>
											<b style={{fontWeight: 550}}>{m.name || 'Name this computer'}</b>
										</button>
									)}
									<span className="mono">{m.mac}</span>
									<button type="button" className="link-btn" style={{textAlign: 'left'}} onClick={() => setAccountFor({mac: m.mac, username: m.account ?? '', password: '', adding: false})}>
										{m.account ? `Account ${m.account}` : 'Set the account'}
									</button>
									<span>
										{m.next ? `Next start: ${imageName(m.next.pick)}` : m.lastBoot ? `Last started ${imageName(m.lastBoot.pick)} ${ago(m.lastBoot.at)}` : m.lastAsked ? `Asked ${ago(m.lastAsked)}` : 'Gets the menu'}
									</span>
								</span>
								<select aria-label={`What ${m.name || m.mac} starts next`} disabled={busy || !m.allowed} value={m.next?.pick ?? ''} onChange={(e) => startNext(m, e.target.value)} style={{maxWidth: 170}}>
									<option value="">The menu</option>
									<option value="local">Its own disk</option>
									{s.catalog
										.filter((c) => s.chosen.includes(c.id))
										.map((c) => (
											<option key={c.id} value={c.id}>
												{c.name}
											</option>
										))}
									<option value="everything">Everything on netboot.xyz</option>
									{(imgs.data?.images ?? []).flatMap((img) => [
										<option key={`run:${img.id}`} value={`run:${img.id}`}>
											{img.name}: run from this server
										</option>,
										<option key={`install:${img.id}`} value={`install:${img.id}`}>
											{img.name}: install
										</option>,
									])}
								</select>
								{s.wake && (
									<button className="btn small" disabled={busy} onClick={() => wake(m)} title="Send a wake packet. It has to be set to wake from the network.">
										<Icon name="power" size={15} /> Wake
									</button>
								)}
								<Switch on={m.allowed} label={`Let ${m.name || m.mac} start from the network`} disabled={busy} onChange={(v) => run('netboot.setMachine', {mac: m.mac, allowed: v})} />
								<button className="round-btn" aria-label={`Remove ${m.name || m.mac}`} disabled={busy} onClick={() => forget(m)}>
									<Icon name="trash" size={16} />
								</button>
								{(imgs.data?.disks ?? [])
									.filter((d) => d.mac === m.mac)
									.map((d) => (
										<div key={d.imageId} className="muted" style={{flexBasis: '100%', display: 'flex', gap: 10, alignItems: 'center', paddingLeft: 44, fontSize: 13}}>
											<span style={{flex: 1}}>
												Disk on this server for {imgs.data?.images.find((i) => i.id === d.imageId)?.name ?? 'an image'}: {gb(d.bytes)}
												{d.behind ? ' · a newer version is published' : ''}
											</span>
											<button className="btn small" disabled={imagesAct.isPending || Boolean(saving && !saving.done)} onClick={() => openSave(d, m.name || m.mac)}>
												Save as a machine
											</button>
											<button className="btn small" disabled={imagesAct.isPending} onClick={() => resetDisk(d, m.name || m.mac)}>
												Start fresh
											</button>
										</div>
									))}
							</div>
						))}
						{saving && (
							<div className={`row static${saving.error ? ' update-error' : ''}`} role={saving.error ? 'alert' : 'status'}>
								<span className="row-ico" style={{'--c': saving.error ? 'var(--red)' : 'var(--accent)'} as CSSProperties}>
									{!saving.done ? <span className="spinner" /> : <Icon name={saving.error ? 'alert' : 'check'} size={18} />}
								</span>
								<span className="main">
									<b style={{fontWeight: 550}}>{saving.error ? `${saving.name} wasn’t saved` : saving.done ? `${saving.name} is a machine on this server` : `Saving ${saving.name}`}</b>
									<span>{saving.error ?? (saving.done ? 'Open it in Machines. Push it to the network again from its Options.' : 'Copying its disk')}</span>
								</span>
							</div>
						)}
						<div className="row static" style={{gap: 10}}>
							<Field label="Network card address" labelHidden placeholder="aa:bb:cc:dd:ee:ff" value={mac} onChange={(e) => setMac(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && mac.trim() && addMachine()} wrapperClassName="grow" autoComplete="off" spellCheck={false} />
							<button className="btn small" disabled={busy || !mac.trim()} onClick={addMachine}>
								Add
							</button>
						</div>
					</Group>

					{s.seen.length > 0 && (
						<Group title="Asked to start from the network" footer={s.who === 'chosen' ? 'These weren’t answered. Add one to give it the menu.' : 'Add one to name it or choose what it starts next.'}>
							{s.seen.map((x) => (
								<Row
									key={x.mac}
									icon="machine"
									color="#8e8e93"
									label={x.mac}
									sub={`${ARCH[x.arch] ?? x.arch} · ${ago(x.at)}`}
									trailing={
										<button className="btn small" disabled={busy || x.arch === 'other'} onClick={() => setAccountFor({mac: x.mac, username: '', password: '', adding: true})}>
											Add
										</button>
									}
								/>
							))}
						</Group>
					)}

					<Group title="Kept on this server" footer="A live image downloads from the internet the first time a computer starts it, and is kept here: later starts come from this server. The least used are cleared when they pass 64 GB.">
						<Row
							icon="download"
							color="var(--teal)"
							label="Live images kept here"
							sub={imgs.data?.kept?.downloading ? 'Downloading now' : undefined}
							value={imgs.data?.kept ? (imgs.data.kept.files ? gb(imgs.data.kept.bytes) : 'None yet') : ''}
							trailing={
								imgs.data?.kept?.files ? (
									<button className="btn small" disabled={imagesAct.isPending} onClick={clearKept}>
										Clear
									</button>
								) : undefined
							}
						/>
					</Group>

					<Group title="On the computer">
						<div className="row static" style={{display: 'block', paddingBlock: 12}}>
							<ul className="muted" style={{margin: 0, paddingLeft: 18, lineHeight: 1.5}}>
								<li>Choose network or PXE boot once from its boot menu (often F12, F11 or Esc while it starts), or put it first in the firmware settings.</li>
								<li>Secure Boot can stay on to reach the menu. Most images aren’t signed for it, so turn it off on that computer if one won’t start.</li>
								<li>It has to be on the same network as this server, with a cable or a network adapter its firmware can use.</li>
							</ul>
						</div>
					</Group>
				</>
			)}

			<Sheet open={accountFor !== null} onClose={() => setAccountFor(null)} label="Account">
				<SheetHeader title={accountFor?.adding ? 'Add this computer' : 'Account on this computer'} subtitle="Created the first time it starts one of your images" onClose={() => setAccountFor(null)} />
				<form
					onSubmit={(e) => {
						e.preventDefault()
						saveAccount(true)
					}}
				>
					<Field id="netboot-user" label="Username" value={accountFor?.username ?? ''} maxLength={32} autoComplete="off" spellCheck={false} onChange={(e) => setAccountFor((a) => (a ? {...a, username: e.target.value} : a))} placeholder="ada" />
					<Field id="netboot-pass" label="Password" type="password" value={accountFor?.password ?? ''} maxLength={256} autoComplete="new-password" onChange={(e) => setAccountFor((a) => (a ? {...a, password: e.target.value} : a))} />
					<p className="muted" style={{margin: '4px 2px 14px'}}>
						The password is stored as a hash. The computer also joins this server, so it shows up for Files and Terminal.
					</p>
					<div className="stack">
						<button className="btn primary block" disabled={busy || !(accountFor?.username ?? '').trim() || !accountFor?.password}>
							{busy && <span className="spinner" />}
							{accountFor?.adding ? 'Add' : 'Save'}
						</button>
						{accountFor?.adding && (
							<button type="button" className="btn block" disabled={busy} onClick={() => saveAccount(false)}>
								Add without an account
							</button>
						)}
					</div>
				</form>
			</Sheet>

			<Sheet open={saveAs !== null} onClose={() => setSaveAs(null)} label="Save as a machine">
				<SheetHeader title="Save as a machine" subtitle={saveAs ? `${saveAs.label}’s disk becomes a machine on this server` : undefined} onClose={() => setSaveAs(null)} />
				<form
					onSubmit={(e) => {
						e.preventDefault()
						saveDisk()
					}}
				>
					<Field id="netboot-save-name" label="Machine name" value={saveName} maxLength={64} onChange={(e) => setSaveName(e.target.value)} />
					<p className="muted" style={{margin: '4px 4px 14px'}}>
						Everything that computer changed is kept. Use the machine here, change it, then push it to the network again from its Options.
					</p>
					<button className="btn primary block" disabled={imagesAct.isPending || !saveName.trim()}>
						Save
					</button>
				</form>
			</Sheet>

			<Sheet open={publishing !== null} onClose={() => setPublishing(null)} label="Publish a machine">
				<SheetHeader title={publishing?.imageId ? 'Update the image' : 'Publish a machine'} subtitle="Computers on your network can run it or install it" onClose={() => setPublishing(null)} />
				<form
					onSubmit={(e) => {
						e.preventDefault()
						publish()
					}}
				>
					<Field
						id="netboot-publish-vm"
						label="Machine"
						control={
							<select id="netboot-publish-vm" className="field" value={pubVm} onChange={(e) => setPubVm(e.target.value)}>
								<option value="">Choose a machine</option>
								{ownVms.map((v) => (
									<option key={v.id} value={v.id}>
										{v.name}
										{v.state === 'running' ? '' : ' (not running)'}
									</option>
								))}
							</select>
						}
					/>
					{!publishing?.imageId && <Field id="netboot-image-name" label="Image name" value={pubName} maxLength={40} onChange={(e) => setPubName(e.target.value)} placeholder="Lab desktop" />}
					<p className="muted" style={{margin: '4px 2px 14px'}}>
						If it’s running, it shuts down while its disk is copied, then starts again. Nothing inside it is changed.
						{publishing?.imageId ? ' Computers running the image from this server keep their own changes on the old version until you start them fresh.' : ''}
					</p>
					<div className="stack">
						<button className="btn primary block" disabled={imagesAct.isPending || !pubVm || (!publishing?.imageId && !pubName.trim())}>
							{imagesAct.isPending && <span className="spinner" />}
							{publishing?.imageId ? 'Publish a new version' : 'Publish'}
						</button>
					</div>
				</form>
			</Sheet>
		</div>
	)
}
