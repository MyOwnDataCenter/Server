import {useEffect, useMemo, useRef, useState, type ReactNode} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {AddFile, type Download} from '../AddFile'
import {mutate, query} from '../api'
import {containerFleetId, SERVER_FLEET_ID} from '../fleet/list'
import {LookPicker, saveChosenLook, type Look} from '../fleet/looks'
import {Icon} from '../icons'
import {isNixosOs, NIXOS_EXAMPLE_LXC} from '../nixos/example'
import {isContainerAgent, isGuestAgent, linuxConnectorOs} from '../swarm/guestLink'
import {ConnectorTask} from '../swarm/ConnectorTask'
import {useSwarm} from '../swarm/Swarm'
import {openTerminalWith} from '../terminalEvent'
import {Group, Row, Sheet, Switch, haptic, useToast} from '../ui'
import {bytes, osColor, osLabel, plain, useContainerAction, useContainerStatus, useContainers, type ContainerStatus, type Distro, type Template} from './containerModel'
import {containerSetupUrl} from './setupTask'

export function NewContainerSheet({onClose}: {onClose: () => void}) {
	const status = useContainerStatus()
	const list = useContainers(status.data?.available === true)
	return (
		<Sheet open onClose={onClose} label="New container" tall>
			<div style={{padding: '4px 16px 24px', display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0}}>
				{status.isLoading ? (
					<div className="skeleton" style={{height: 160, borderRadius: 16}} />
				) : status.data && !status.data.available ? (
					<>
						<div className="sheet-drag" style={{display: 'flex', alignItems: 'center', gap: 8}}>
							<button type="button" className="btn small" onClick={onClose}>
								<Icon name="close" size={15} /> Close
							</button>
							<b>New container</b>
						</div>
						<SetUp status={status.data} onCheck={() => status.refetch()} checking={status.isFetching} />
					</>
				) : status.isError ? (
					<p className="quiet">{(status.error as Error).message}</p>
				) : (
					<CreateContainer onDone={onClose} existing={(list.data ?? []).map((c) => c.name)} backLabel="Close" serverName={undefined} dragTitle />
				)}
			</div>
		</Sheet>
	)
}

function RemoteContainerSetup({computer, status, onCheck, checking}: {computer: {id: string; name: string}; status: Extract<ContainerStatus, {available: false}>; onCheck: () => void; checking: boolean}) {
	const granted = status.containersAllowed !== false
	return (
		<div className="glass" style={{padding: 16, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0}}>
			<b>Set up containers</b>
			<span className="quiet">{status.reason}</span>
			{granted ? (
				<ConnectorTask
					name={computer.name}
					url={containerSetupUrl(computer.id)}
					intro={`${computer.name} downloads the setup from this server and runs it. When it asks, type your password here. It goes only to that command, and it is not saved.`}
					action="Set up"
					runningLabel="Setting up"
					icon="server"
					stale={`Update the connector on ${computer.name}, then try Set up again.`}
					onDone={onCheck}
				/>
			) : null}
			<div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
				<button type="button" className="btn small" disabled={checking} onClick={onCheck}>
					{checking ? <span className="spinner" /> : <Icon name="restart" size={15} />} Check again
				</button>
			</div>
		</div>
	)
}

export function SetUp({status, onCheck, checking, computer}: {status: Extract<ContainerStatus, {available: false}>; onCheck: () => void; checking: boolean; computer?: {id: string; name: string}}) {
	const toast = useToast()
	if (computer) return <RemoteContainerSetup computer={computer} status={status} onCheck={onCheck} checking={checking} />
	return (
		<div className="glass" style={{padding: 16, display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0}}>
			<b>Set up containers</b>
			<span className="quiet">{status.reason}</span>
			<span className="quiet">
				Run this one command in a terminal on this server. It asks for your password, sets up Incus in its per-user mode (your own walled-off space for containers; nothing is opened to the network until you add a port), and is safe to run again:
			</span>
			<pre className="mono" style={{fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0}}>
				{status.setupCommand}
			</pre>
			<div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
				<button type="button" className="btn small" onClick={() => (haptic(6), openTerminalWith(status.setupCommand))}>
					<Icon name="terminal" size={15} /> Open in Terminal
				</button>
				<button
					type="button"
					className="btn small"
					onClick={async () => {
						try {
							await navigator.clipboard.writeText(status.setupCommand)
							toast('Copied')
						} catch {
							toast('Couldn’t copy here. Select the text instead.', true)
						}
					}}
				>
					<Icon name="copy" size={15} /> Copy
				</button>
				<button type="button" className="btn small" disabled={checking} onClick={onCheck}>
					{checking ? <span className="spinner" /> : <Icon name="restart" size={15} />} Check again
				</button>
			</div>
		</div>
	)
}

const NAME = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/
export const nameProblemOf = (name: string, existing: string[]) => (!name ? 'Give it a name' : !NAME.test(name) ? 'Lowercase letters, numbers and dashes, starting with a letter' : existing.includes(name) ? 'That name is taken' : null)

export function TextField({id, label, value, onChange, hint, placeholder, numeric, type, area}: {id: string; label: string; value: string; onChange: (v: string) => void; hint?: ReactNode; placeholder?: string; numeric?: boolean; type?: string; area?: boolean}) {
	return (
		<div className="field">
			<label htmlFor={id}>{label}</label>
			{area ? (
				<textarea id={id} value={value} placeholder={placeholder} rows={3} onChange={(e) => onChange(e.target.value)} />
			) : (
				<input
					id={id}
					type={type}
					value={value}
					placeholder={placeholder}
					inputMode={numeric ? 'numeric' : undefined}
					autoCapitalize="none"
					autoCorrect="off"
					spellCheck={false}
					onChange={(e) => onChange(numeric ? e.target.value.replace(/\D/g, '') : e.target.value)}
				/>
			)}
			{hint ? <span className="hint">{hint}</span> : null}
		</div>
	)
}

export function SwitchRow({label, sub, on, onChange, disabled}: {label: string; sub?: ReactNode; on: boolean; onChange: (v: boolean) => void; disabled?: boolean}) {
	return (
		<div className="row static">
			<span className="main">
				<b style={{fontWeight: 550}}>{label}</b>
				{sub ? <span>{sub}</span> : null}
			</span>
			<Switch on={on} onChange={onChange} label={label} disabled={disabled} />
		</div>
	)
}

type CreateHost = {id: string; name: string}

function useHostContainerStatus(hostId: string | undefined, enabled: boolean) {
	const remote = !!hostId && hostId !== SERVER_FLEET_ID
	return useQuery({
		queryKey: ['containers.hostStatus', hostId],
		queryFn: () => query<ContainerStatus>('containers.hostStatus', remote ? {hostId} : undefined),
		enabled: enabled && !!hostId,
		staleTime: 0,
		refetchInterval: (q) => (q.state.data && !q.state.data.available ? 5000 : false),
	})
}

function HostPick({host, online, onPick}: {host: CreateHost; online: boolean; onPick: () => void}) {
	const remote = host.id !== SERVER_FLEET_ID
	const status = useHostContainerStatus(host.id, online)
	const unavailable = remote && status.data && !status.data.available
	const setupReason = status.data && !status.data.available ? status.data.reason : ''
	const sub = !online ? 'Offline right now' : unavailable ? setupReason : remote ? 'Joined computer' : 'This server'
	return (
		<Row
			icon="machine"
			label={host.name}
			sub={sub}
			onClick={() => online && (haptic(6), onPick())}
			trailing={!online || unavailable ? <span className="quiet">Unavailable</span> : undefined}
		/>
	)
}

function HostStatusRow({host, onBack, backLabel = 'Back to hosts'}: {host: CreateHost; onBack: () => void; backLabel?: string}) {
	const remote = host.id !== SERVER_FLEET_ID
	const status = useHostContainerStatus(host.id, true)
	if (!remote) return null
	if (status.isLoading) return <div className="skeleton" style={{height: 56, borderRadius: 12}} />
	if (status.isError) return <p className="quiet">{(status.error as Error).message}</p>
	if (status.data && !status.data.available)
		return (
			<>
				<Row icon="back" label={backLabel} onClick={onBack} />
				<SetUp status={status.data} onCheck={() => status.refetch()} checking={status.isFetching} computer={host} />
			</>
		)
	return null
}

export function CreateContainer({
	onDone,
	existing,
	backLabel = 'Containers',
	serverName = 'This server',
	lockedHost,
	dragTitle = false,
}: {
	onDone: () => void
	existing: string[]
	backLabel?: string
	serverName?: string
	lockedHost?: CreateHost
	dragTitle?: boolean
}) {
	const swarm = useSwarm()
	const computers = (swarm.data ?? []).filter((a) => !isGuestAgent(a) && !isContainerAgent(a))
	const hosts = useMemo<CreateHost[]>(
		() => (lockedHost ? [lockedHost] : [{id: SERVER_FLEET_ID, name: serverName}, ...computers.map((a) => ({id: a.id, name: a.name}))]),
		[lockedHost, computers, serverName],
	)
	const [host, setHost] = useState<CreateHost | null>(lockedHost ?? (hosts.length > 1 ? null : hosts[0]))
	const [everything, setEverything] = useState(false)
	const library = useQuery({queryKey: ['containers.images', everything], queryFn: () => query<Distro[]>('containers.images', {all: everything}), staleTime: 30 * 60_000, retry: false})
	const mine = useQuery({
		queryKey: ['containers.templates', host?.id ?? SERVER_FLEET_ID],
		queryFn: () => query<Template[]>('containers.templates', host && host.id !== SERVER_FLEET_ID ? {hostId: host.id} : undefined),
		enabled: !!host,
		retry: false,
	})
	const tplFiles = useQuery({
		queryKey: ['containers.templateFiles'],
		queryFn: () => query<{files: {path: string; name: string; size: number}[]; downloads: Download[]; imports: {template: string; file: string; error: string | null}[]}>('containers.templateFiles'),
		retry: false,
		refetchInterval: (q) => (q.state.data && (q.state.data.downloads.some((d) => !d.error) || q.state.data.imports.some((i) => !i.error)) ? 2000 : false),
	})
	const qc = useQueryClient()
	const toast = useToast()
	const importing = tplFiles.data?.imports ?? []
	const wasImporting = useRef(0)
	useEffect(() => {
		const now = importing.filter((i) => !i.error).length
		if (now < wasImporting.current) qc.invalidateQueries({queryKey: ['containers.templates']})
		wasImporting.current = now
	}, [importing, qc])
	const importFile = async (path: string) => {
		try {
			const r = await mutate<{template: string}>('containers.importTemplate', {path})
			toast(`Importing as the template ${r.template}`)
			qc.invalidateQueries({queryKey: ['containers.templateFiles']})
		} catch (e) {
			toast(plain(e as Error), true)
		}
	}
	const action = useContainerAction()
	const [installConnector, setInstallConnector] = useState(true)
	const [lanIdentity, setLanIdentity] = useState(false)
	const [image, setImage] = useState<{id: string; label: string; os: string} | null>(null)
	const [name, setName] = useState('')
	const [cpus, setCpus] = useState('1')
	const [memory, setMemory] = useState('1024')
	const [disk, setDisk] = useState('8')
	const [autostart, setAutostart] = useState(true)
	const [password, setPassword] = useState('')
	const [sshKey, setSshKey] = useState('')
	const [nixosConfig, setNixosConfig] = useState('')
	const [chosenLook, setChosenLook] = useState<Look>({})
	const nixosImage = image ? isNixosOs(image.os) : false
	const canInstallConnector = !!image && linuxConnectorOs(image.os)
	const nameProblem = nameProblemOf(name, existing)
	const pick = (id: string, label: string, os: string, suggested: string) => (haptic(6), setImage({id, label, os}), setName(name || suggested))
	const remote = host?.id !== SERVER_FLEET_ID
	const hostReady = useHostContainerStatus(host?.id, !!host)
	const wired = hostReady.data?.wiredLan === true
	const lanOn = wired && lanIdentity
	const create = () =>
		action.mutate(
			{
				path: 'containers.create',
				input: {
					name,
					image: image!.id,
					cpus: Number(cpus),
					memoryMiB: Number(memory),
					diskGiB: Number(disk),
					autostart,
					rootPassword: password || undefined,
					sshKey: sshKey.trim() || undefined,
					connector: canInstallConnector && installConnector,
					...(host && host.id !== SERVER_FLEET_ID ? {hostId: host.id} : {}),
					...(nixosImage && nixosConfig.trim() ? {nixosConfig} : {}),
					...(lanOn ? {lanIdentity: true} : {}),
				},
				done: `Creating ${name}. The first container of a system takes a minute to download.`,
			},
			{
				onSuccess: () => {
					void saveChosenLook('container', containerFleetId({name, hostId: host?.id}), chosenLook, qc)
					onDone()
				},
			},
		)
	if (!host) {
		return (
			<div className="ct-col" style={{display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0}}>
				<div className={dragTitle ? 'sheet-drag' : undefined} style={{display: 'flex', alignItems: 'center', gap: 8}}>
					<button type="button" className="btn small" onClick={onDone}>
						<Icon name={backLabel === 'Close' ? 'close' : 'back'} size={15} /> {backLabel}
					</button>
					<b>Where should it run?</b>
				</div>
				<Group title="Host">
					{hosts.map((h) => (
						<HostPick key={h.id} host={h} online={h.id === SERVER_FLEET_ID || !!computers.find((a) => a.id === h.id)?.online} onPick={() => setHost(h)} />
					))}
				</Group>
			</div>
		)
	}
	const remoteBlocked = remote && hostReady.data && !hostReady.data.available
	return (
		<div className="ct-col" style={{display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', gap: 12, minWidth: 0}}>
			<div className={dragTitle ? 'sheet-drag' : undefined} style={{display: 'flex', alignItems: 'center', gap: 8}}>
				<button type="button" className="btn small" onClick={lockedHost || hosts.length <= 1 ? onDone : () => setHost(null)}>
					<Icon name={!lockedHost && hosts.length > 1 ? 'back' : backLabel === 'Close' ? 'close' : 'back'} size={15} /> {!lockedHost && hosts.length > 1 ? 'Hosts' : backLabel}
				</button>
				<b>New container{lockedHost || hosts.length > 1 ? ` on ${host.name}` : ''}</b>
			</div>
			{remoteBlocked ? <HostStatusRow host={host} onBack={lockedHost ? onDone : () => setHost(null)} backLabel={lockedHost ? `Back to ${host.name}` : 'Back to hosts'} /> : null}
			{!remoteBlocked && !image ? (
				<>
					{!!mine.data?.length && (
						<Group title="Your templates">
							{mine.data.map((t) => (
								<Row key={t.alias} icon="save" color={osColor(t.os)} label={t.name} sub={[osLabel(t), t.from && `from ${t.from}`, t.size ? bytes(t.size) : ''].filter(Boolean).join(' · ')} onClick={() => pick(`template:${t.alias}`, t.name, t.os, `${t.name}-1`)} />
							))}
						</Group>
					)}
					{!remote ? (
						<>
							<Group title="Template files on this server" footer="Container templates in your Home folder, like a Proxmox CT template (.tar.zst, .tar.xz, .tar.gz) or an Incus image. Importing one adds it to Your templates. Images made for Incus or LXD work best; a Proxmox template may need its network set up inside.">
								{importing.map((i) => (
									<Row key={i.template} icon="save" label={i.error ? `${i.template}: couldn’t import` : `Importing ${i.template}…`} sub={i.error ?? i.file} />
								))}
								{(tplFiles.data?.files ?? []).map((f) => (
									<Row
										key={f.path}
										icon="zip"
										label={f.name}
										sub={`${bytes(f.size)} · ${f.path.replace(/^\/Home\//, '')}`}
										trailing={
											<button type="button" className="btn small" onClick={() => importFile(f.path)}>
												Import
											</button>
										}
									/>
								))}
								{!tplFiles.isLoading && !tplFiles.data?.files.length && !importing.length && <p className="quiet" style={{padding: '4px 12px'}}>None yet.</p>}
							</Group>
							<AddFile
								what="a template"
								accept=".gz,.xz,.zst,.bz2,.tgz,.txz"
								linkProcedure="containers.downloadTemplate"
								linkPlaceholder="https://…/debian-12-standard_amd64.tar.zst"
								downloads={tplFiles.data?.downloads ?? []}
								onAdded={() => qc.invalidateQueries({queryKey: ['containers.templateFiles']})}
							/>
						</>
					) : null}
					<div className="glass group" style={{padding: '2px 0'}}>
						<SwitchRow label="Show every system" sub="All of Incus’s library, not only the main ones." on={everything} onChange={setEverything} />
					</div>
					{library.isLoading ? (
						<div className="skeleton" style={{height: 200, borderRadius: 16}} />
					) : library.isError ? (
						<p className="quiet">{(library.error as Error).message}</p>
					) : !library.data?.length ? (
						<p className="quiet">The library came back empty. Check that this server can reach images.linuxcontainers.org, then come back.</p>
					) : (
						(library.data ?? []).map((d) => (
							<Group key={d.os} title={d.name}>
								{d.releases.map((r) => (
									<Row key={r.alias} icon="category" color={osColor(d.os)} label={`${d.name} ${r.release}`} sub={r.alias} onClick={() => pick(r.alias, `${d.name} ${r.release}`, d.os, `${d.os === 'archlinux' ? 'arch' : d.os}-1`)} />
								))}
							</Group>
						))
					)}
				</>
			) : !remoteBlocked && image ? (
				<div className="glass group" style={{padding: '12px 14px'}}>
					<Row icon="category" color={osColor(image.os)} label={image.label} sub="Change" onClick={() => setImage(null)} />
					<TextField id="ct-name" label="Name" value={name} onChange={(v) => setName(v.toLowerCase())} hint={name && nameProblem} />
					<LookPicker flat value={chosenLook} onChange={setChosenLook} icon="category" bg={osColor(image.os)} />
					<TextField id="ct-cpu" label="CPUs" value={cpus} onChange={setCpus} numeric />
					<TextField id="ct-mem" label="Memory (MB)" value={memory} onChange={setMemory} numeric />
					<TextField id="ct-disk" label="Disk (GB)" value={disk} onChange={setDisk} numeric />
					<SwitchRow
						label={remote ? 'Start with the computer' : 'Start with the server'}
						sub={remote ? 'Starts by itself after that computer restarts.' : 'Starts by itself after the server restarts.'}
						on={autostart}
						onChange={setAutostart}
					/>
					<SwitchRow
						label="Own address on the network"
						sub={!wired ? 'A wired connection is needed.' : lanOn ? 'Gets its own address and name on your network. The connector uses a private link to this server.' : 'Uses this server’s network. Cannot change this server’s name.'}
						on={lanOn}
						onChange={setLanIdentity}
						disabled={!wired || action.isPending}
					/>
					{canInstallConnector ? (
						<>
							<SwitchRow label="Install connector" sub="Joins this container as its root, so updates and packages work. That root is not root on this server." on={installConnector} onChange={setInstallConnector} />
						</>
					) : (
						<p className="quiet">This operating system can’t run the connector. It runs on Linux with systemd or Alpine OpenRC.</p>
					)}
					<TextField id="ct-pw" label="Root password (optional)" type="password" value={password} onChange={setPassword} hint={remote ? 'Applied on that computer and not stored.' : 'For signing in on this container or over SSH. It isn’t stored by My Own Data Center.'} />
					<TextField id="ct-key" label="SSH public key (optional)" value={sshKey} onChange={setSshKey} placeholder="ssh-ed25519 AAAA… you@laptop" area hint={remote ? 'Applied on that computer and not stored. Install an SSH server inside to use it.' : 'Added for root. Install an SSH server inside to use it.'} />
					{nixosImage ? (
						<TextField
							id="ct-nixos-config"
							label="NixOS configuration"
							value={nixosConfig}
							onChange={setNixosConfig}
							area
							placeholder={NIXOS_EXAMPLE_LXC}
							hint={
								remote
									? 'Optional. Saved on that computer and mounted into the container; the guest applies it on boot.'
									: 'Optional. Saved on this server and mounted into the container; the guest applies it on boot.'
							}
						/>
					) : null}
					<button type="button" className="btn block" style={{marginTop: 8}} disabled={!!nameProblem || action.isPending} onClick={create}>
						{action.isPending ? <span className="spinner" /> : <Icon name="plus" size={18} />} Create container
					</button>
				</div>
			) : null}
		</div>
	)
}

