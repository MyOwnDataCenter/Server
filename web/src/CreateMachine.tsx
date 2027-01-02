import {useEffect, useMemo, useRef, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {AddFile, AddFileCard, type Download} from './AddFile'
import {ImportDiskImage} from './ImportDiskImage'
import {MachineStepper} from './MachineStepper'
import {query, type MachineCapabilities, type MemoryUsage, type OsImage} from './api'
import {useAction, useBootstrap, useCpu, useMachines, useMemory, useUser} from './data'
import {SERVER_FLEET_ID} from './fleet/list'
import {LookPicker, saveChosenLook, type Look} from './fleet/looks'
import {isOwner} from './isOwner'
import {DriveSelect, useDiskPlaces} from './machines/DrivePicker'
import {placeInput, SYSTEM_PLACE} from './machines/drives'
import {defaultCores, defaultMemoryGb, diskRange, hostMaxMemoryGb, machineUsernameHint, machineUsernameOk, nextDiskGb} from './machineForm'
import {Icon} from './icons'
import {osLook} from './osLook'
import {isContainerAgent, isGuestAgent, linuxConnectorOs} from './swarm/guestLink'
import {agentMay, useSwarm, type Agent} from './swarm/Swarm'
import {NIXOS_EXAMPLE_VM} from './nixos/example'
import {SwitchRow} from './containers/CreateContainerSheet'
import {Field, Group, Row, Sheet, SheetHeader, Switch, bytes, haptic} from './ui'

const LAN_OFF = 'Uses this server’s network. Cannot change this server’s name.'
const LAN_ON = 'Gets its own address and name on your network. It can’t reach this server itself.'
const LAN_WIFI = 'A wired connection is needed.'

type Spec = {cores: number; memoryGb: number; diskSizeGb: number; minCores: number; minMemoryGb: number; minDiskSizeGb: number}
const spec = (cores: number, memoryGb: number, diskSizeGb: number, minCores: number, minMemoryGb: number, minDiskSizeGb: number): Spec => ({
	cores,
	memoryGb,
	diskSizeGb,
	minCores,
	minMemoryGb,
	minDiskSizeGb,
})
const FALLBACK = spec(2, 4, 40, 1, 1, 1)
const SPECS: Record<string, Spec> = {
	'ubuntu:Desktop': spec(4, 8, 40, 2, 4, 25),
	'ubuntu:Server': spec(2, 2, 20, 1, 1, 5),
	'fedora:Desktop': spec(4, 8, 40, 2, 4, 25),
	'fedora:Server': spec(2, 2, 20, 1, 1, 5),
	'debian:Desktop': spec(2, 4, 25, 1, 1, 10),
	'debian:Server': spec(2, 2, 15, 1, 1, 4),
	'arch:Server': spec(2, 2, 20, 1, 1, 4),
	alpine: spec(2, 1, 8, 1, 1, 2),
	'opensuse:Server': spec(2, 2, 20, 1, 1, 4),
	'rocky:Server': spec(2, 2, 20, 1, 1, 5),
	'cachyos:Desktop': spec(4, 8, 40, 2, 4, 20),
	'linuxmint:Cinnamon': spec(2, 4, 40, 2, 2, 20),
	android: spec(4, 8, 40, 2, 4, 25),
	omarchy: spec(4, 8, 40, 2, 4, 25),
	up: spec(4, 8, 40, 2, 4, 40),
	'modc-os': spec(4, 8, 60, 2, 4, 40),
	'windows-11': spec(4, 8, 96, 2, 4, 64),
	'windows-server': spec(4, 8, 80, 2, 4, 32),
	'windows-7': spec(2, 2, 40, 1, 2, 20),
	'windows-xp': spec(1, 1, 20, 1, 1, 2),
	'windows-98': spec(1, 1, 2, 1, 1, 1),
}
const specFor = (os: OsImage) => SPECS[`${os.familyId}:${os.variantName}`] ?? SPECS[os.familyId] ?? FALLBACK

type HostCaps = MachineCapabilities & {threads?: number; memoryTotalMb?: number}
type CreateHost = {id: string; name: string}

function HostVmPick({host, computer, onPick}: {host: CreateHost; computer?: Agent; onPick: () => void}) {
	const remote = host.id !== SERVER_FLEET_ID
	const online = !remote || !!computer?.online
	const allowed = !remote || (!!computer && agentMay(computer, 'vms'))
	const caps = useQuery({
		queryKey: ['machines.capabilities', host.id],
		queryFn: () => query<HostCaps>('machines.capabilities', remote ? {hostId: host.id} : undefined),
		enabled: online && allowed,
		staleTime: 60_000,
	})
	const ready = caps.data?.libvirtAvailable === true
	const noLibvirt = caps.data?.libvirtAvailable === false
	const checking = online && allowed && caps.isPending
	const checkFailed = caps.isError && !ready
	const unavailable = !online || !allowed || noLibvirt || checkFailed
	const canPick = online && allowed && ready
	const sub = !online ? 'Offline right now' : !allowed ? 'Virtual machines aren’t allowed here' : checkFailed ? ((caps.error as Error).message || 'Couldn’t check this host') : noLibvirt ? (remote ? `Virtual machines aren’t available on ${host.name}` : 'Virtual machines aren’t available on this server') : checking ? 'Checking…' : remote ? 'Joined computer' : 'This server'
	return (
		<Row
			icon="machine"
			label={host.name}
			sub={sub}
			disabled={!canPick}
			onClick={() => canPick && (haptic(6), onPick())}
			trailing={unavailable ? <span className="quiet">Unavailable</span> : checking ? <span className="quiet">Checking</span> : undefined}
		/>
	)
}

export function CreateMachine({open, onClose, host}: {open: boolean; onClose: () => void; host?: {id: string; name: string}}) {
	return <CreateMachineHost open={open} onClose={onClose} lockedHost={host} />
}

function CreateMachineHost({open, onClose, lockedHost}: {open: boolean; onClose: () => void; lockedHost?: CreateHost}) {
	const boot = useBootstrap()
	const serverName = boot?.server?.device || 'This server'
	const swarm = useSwarm()
	const computers = (swarm.data ?? []).filter((a) => !isGuestAgent(a) && !isContainerAgent(a))
	const hosts = useMemo<CreateHost[]>(
		() => (lockedHost ? [lockedHost] : [{id: SERVER_FLEET_ID, name: serverName}, ...computers.map((a) => ({id: a.id, name: a.name}))]),
		[lockedHost, computers, serverName],
	)
	const [picked, setPicked] = useState<CreateHost | null>(null)
	const onlyHost = !lockedHost && swarm.isSuccess && computers.length === 0 ? (hosts[0] ?? {id: SERVER_FLEET_ID, name: serverName}) : null
	if (onlyHost && !picked) setPicked(onlyHost)
	const host = lockedHost ?? picked ?? onlyHost
	const canPick = !lockedHost && !onlyHost
	const swarmLoading = swarm.isPending && !swarm.isFetched
	const swarmFailed = swarm.isFetched && swarm.data === undefined
	if (!host) {
		return (
			<Sheet open={open} onClose={onClose} label="New machine" tall>
				<SheetHeader title="Where should it run?" onClose={onClose} />
				{swarmLoading ? (
					<div className="skeleton" style={{height: 160, borderRadius: 16}} />
				) : (
					<>
						{swarmFailed && (
							<div className="error" role="alert">
								<Icon name="alert" size={18} />
								Couldn’t load joined computers: {(swarm.error as Error | null)?.message || 'Couldn’t load joined computers'}
							</div>
						)}
						<Group title="Host">
							{hosts.map((h) => (
								<HostVmPick key={h.id} host={h} computer={computers.find((a) => a.id === h.id)} onPick={() => setPicked(h)} />
							))}
						</Group>
					</>
				)}
			</Sheet>
		)
	}
	return <LocalCreateMachine open={open} onClose={onClose} host={host} onHosts={canPick ? () => setPicked(null) : undefined} />
}

function LocalCreateMachine({open, onClose, host, onHosts}: {open: boolean; onClose: () => void; host: {id: string; name: string}; onHosts?: () => void}) {
	const remote = host.id !== 'server'
	const caps = useQuery({
		queryKey: ['machines.capabilities', host.id],
		queryFn: () => query<HostCaps>('machines.capabilities', remote ? {hostId: host.id} : undefined),
		enabled: open,
		staleTime: 60_000,
	})
	const images = useQuery({
		queryKey: ['machines.osImages'],
		queryFn: () => query<OsImage[]>('machines.osImages'),
		enabled: open,
		refetchInterval: (q) => ((q.state.data ?? []).some((i) => i.state === 'downloading') ? 2000 : false),
	})
	const ownIsos = useQuery({queryKey: ['machines.localIsos'], queryFn: () => query<OsImage[]>('machines.localIsos'), enabled: open && !remote, staleTime: 15_000})
	const isOwnerHere = isOwner(useUser().data)
	const isoDownloads = useQuery({
		queryKey: ['machines.isoDownloads'],
		queryFn: () => query<Download[]>('machines.isoDownloads'),
		enabled: open && !remote && isOwnerHere,
		retry: false,
		refetchInterval: (q) => ((q.state.data ?? []).some((d) => !d.error) ? 2000 : false),
	})
	const qcIso = useQueryClient()
	const downloadingIsos = (isoDownloads.data ?? []).filter((d) => !d.error).length
	const wasDownloading = useRef(0)
	useEffect(() => {
		if (downloadingIsos < wasDownloading.current) qcIso.invalidateQueries({queryKey: ['machines.localIsos']})
		wasDownloading.current = downloadingIsos
	}, [downloadingIsos, qcIso])
	const [picked, setPicked] = useState<OsImage | null>(null)
	const [importing, setImporting] = useState(false)
	const close = () => {
		setPicked(null)
		setImporting(false)
		onClose()
	}
	const hostArch = caps.data?.hostArchitecture ?? 'amd64'
	const list = useMemo(
		() =>
			(images.data ?? [])
				.filter((i) => !i.custom && caps.data?.hostArchitecture != null && i.arch === hostArch)
				.sort((a, b) => a.name.localeCompare(b.name) || (a.variantName ?? '').localeCompare(b.variantName ?? '')),
		[images.data, hostArch, caps.data?.hostArchitecture],
	)

	const renderRow = (os: OsImage) => {
								const look = osLook(os.familyId)
								const emulated = os.arch !== hostArch
								return (
									<button
										key={os.id}
										className="row"
										onClick={() => {
											haptic(6)
											setPicked(os)
										}}
									>
										<span className="vm-os" style={{width: 46, height: 46, borderRadius: 13, background: look.bg}}>
											<Icon name={look.icon} size={24} />
										</span>
										<span className="main">
											<b>
												{os.name}
												{os.variantName ? ` ${os.variantName}` : ''}
											</b>
											<span>
												{os.version} · {bytes(os.sizeMb * 1e6, 1)}
												{emulated ? ` · ${os.arch} (emulated, slow)` : ''}
												{os.evaluation ? ' · evaluation' : ''}
											</span>
										</span>
										{os.state === 'downloaded' ? (
											<span className="pill" style={{'--c': 'var(--green)'} as React.CSSProperties}>
												<i />
												ready
											</span>
										) : os.state === 'downloading' ? (
											<span className="pill busy" style={{'--c': 'var(--blue)'} as React.CSSProperties}>
												<i />
												{os.downloadProgress ?? 0}%
											</span>
										) : (
											<Icon name="chevron" size={18} className="chev" />
										)}
									</button>
								)
							}

	return (
		<Sheet open={open} onClose={close} label="New machine" tall>
			{importing ? <ImportDiskImage onBack={() => setImporting(false)} onDone={close} /> : picked ? (
				<Configure os={picked} hostArch={hostArch} host={host} caps={caps.data} onBack={() => setPicked(null)} onDone={close} />
			) : (
				<>
					{onHosts ? (
						<div className="sheet-head">
							<button className="icon-btn" style={{alignSelf: 'center'}} aria-label="Hosts" onClick={onHosts}>
								<Icon name="back" size={18} stroke={2.2} />
							</button>
							<div className="main">
								<h3>New machine</h3>
								<p>{host.name}</p>
							</div>
							<button className="round-btn" aria-label="Close" onClick={close}>
								<Icon name="close" size={18} stroke={2.2} />
							</button>
						</div>
					) : (
						<SheetHeader title="New machine" subtitle={remote ? host.name : 'Choose an operating system'} onClose={close} />
					)}
					{caps.data?.performanceWarning && (
						<div className="error" role="alert" style={{marginBottom: 12}}>
							<Icon name="alert" size={18} />
							{caps.data.performanceWarning}
						</div>
					)}
					{caps.error && (
						<div className="error" role="alert">
							<Icon name="alert" size={18} />
							{remote ? `Couldn’t check what ${host.name} can run: ` : 'Couldn’t check what this server can run: '}
							{(caps.error as Error).message}
						</div>
					)}
					{caps.data && !caps.data.libvirtAvailable && (
						<div className="error" role="alert">
							<Icon name="alert" size={18} />
							{remote ? `Virtual machines aren’t available on ${host.name}.` : 'Virtual machines aren’t available on this server.'}
						</div>
					)}
					<div style={{overflowY: 'auto', flex: 1, margin: '0 -20px', padding: '0 20px 20px'}}>
						{images.isLoading && Array.from({length: 5}, (_, i) => <div key={i} className="skeleton" style={{height: 64, margin: '8px 0'}} />)}
						{images.error && (
							<div className="error" role="alert">
								<Icon name="alert" size={18} />
								{(images.error as Error).message}
							</div>
						)}
						<div className="glass group" style={{borderRadius: 18, '--inset': '74px'} as React.CSSProperties}>
							{list.map(renderRow)}
						</div>
						{remote ? (
							<p className="footer-note" style={{textAlign: 'left'}}>
								The operating system is downloaded on {host.name}. An ISO from this server’s files stays here.
							</p>
						) : (
							<>
								<div className="section-head" style={{marginTop: 18}}>
									<h2>Your own image</h2>
								</div>
								{(ownIsos.data ?? []).length > 0 && (
									<div className="glass group" style={{borderRadius: 18, '--inset': '74px'} as React.CSSProperties}>
										{ownIsos.data!.map(renderRow)}
									</div>
								)}
								{isOwnerHere && (
									<div style={{display: 'grid', gap: 12}}>
										<AddFile
											what="an ISO"
											accept=".iso"
											linkProcedure="machines.downloadIso"
											linkPlaceholder="https://…/installer.iso"
											downloads={isoDownloads.data ?? []}
											onAdded={() => (qcIso.invalidateQueries({queryKey: ['machines.isoDownloads']}), qcIso.invalidateQueries({queryKey: ['machines.localIsos']}))}
										>
											<p className="footer-note" style={{textAlign: 'left'}}>
												{(ownIsos.data ?? []).length ? 'ISOs found in your Home folder. ' : 'Put an .iso file anywhere in Files (Downloads is fine) and it shows up here. '}
												Windows 10 and 11 install by themselves with your account: get the ISO from microsoft.com/software-download. Other ISOs boot their installer on the Desktop for you to finish.
											</p>
										</AddFile>
										<AddFileCard title="Import disk image">
											<button type="button" className="btn small" style={{justifySelf: 'start'}} onClick={() => (haptic(6), setImporting(true))}>
												<Icon name="disk" size={14} /> Choose an image
											</button>
											<span className="quiet" style={{fontSize: 13}}>Create a machine from a RAW or QCOW2 disk. The original file stays unchanged.</span>
										</AddFileCard>
									</div>
								)}
							</>
						)}
					</div>
				</>
			)}
		</Sheet>
	)
}

function Configure({os, hostArch, host, caps, onBack, onDone}: {os: OsImage; hostArch: string; host: {id: string; name: string}; caps?: HostCaps; onBack: () => void; onDone: () => void}) {
	const cpu = useCpu()
	const mem = useMemory()
	const remote = host.id !== 'server'
	if (remote ? !caps : cpu.isPending || mem.isPending) {
		return (
			<div style={{overflowY: 'auto', flex: 1, margin: '0 -20px', padding: '8px 20px'}}>
				<div className="skeleton" style={{height: 64, margin: '8px 0'}} />
				<div className="skeleton" style={{height: 160, margin: '8px 0'}} />
			</div>
		)
	}
	if (remote) {
		const threads = caps?.threads ?? 1
		const maxMemoryGb = Math.max(1, Math.floor((caps?.memoryTotalMb ?? 2048) / 1024) - 1)
		return <ConfigureForm os={os} hostArch={hostArch} host={host} onBack={onBack} onDone={onDone} threads={threads} memory={null} maxMemoryGb={maxMemoryGb} wiredLan={caps?.wiredLan} />
	}
	return <ConfigureForm os={os} hostArch={hostArch} host={host} onBack={onBack} onDone={onDone} threads={cpu.data?.threads ?? 4} memory={mem.data ?? null} wiredLan={caps?.wiredLan} />
}

function ConfigureForm({os, hostArch, host, onBack, onDone, threads, memory, maxMemoryGb: maxFromHost, wiredLan}: {os: OsImage; hostArch: string; host: {id: string; name: string}; onBack: () => void; onDone: () => void; threads: number; memory: MemoryUsage | null; maxMemoryGb?: number; wiredLan?: boolean}) {
	const user = useUser()
	const machines = useMachines()
	const action = useAction()
	const profile = specFor(os)
	const maxMemoryGb = maxFromHost ?? hostMaxMemoryGb(memory)
	const disk = diskRange(os, profile.minDiskSizeGb)
	const baseName = `${os.name}${os.variantName ? ` ${os.variantName}` : ''}`
	const taken = new Set((machines.data ?? []).map((m) => m.name.toLowerCase()))
	let suggestion = baseName
	for (let n = 2; taken.has(suggestion.toLowerCase()); n++) suggestion = `${baseName} ${n}`

	const [name, setName] = useState(suggestion)
	const [cores, setCores] = useState(defaultCores(profile, threads))
	const [monitors, setMonitors] = useState(1)
	const [memoryGb, setMemoryGb] = useState(maxFromHost != null ? Math.min(Math.max(profile.memoryGb, profile.minMemoryGb), maxMemoryGb) : defaultMemoryGb(profile, memory))
	const [diskSizeGb, setDisk] = useState(Math.min(disk.max, Math.max(disk.min, profile.diskSizeGb)))
	const [username, setUsername] = useState((user.data?.name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 20))
	const [password, setPassword] = useState('')
	const [encryptionPassword, setEncryptionPassword] = useState('')
	const [licenseKey, setLicenseKey] = useState('')
	const [error, setError] = useState('')
	const [nixosConfig, setNixosConfig] = useState('')
	const [installConnector, setInstallConnector] = useState(true)
	const owner = isOwner(user.data)
	// MODC-OS is a server of its own. With this one's address, opening it would open this one.
	const [chosenLan, setLanIdentity] = useState<boolean | null>(null)
	const lanIdentity = chosenLan ?? (owner && (os.familyId === 'modc-os' || os.name === 'Up MODC Server'))
	const [chosenLook, setChosenLook] = useState<Look>({})
	const remote = host.id !== 'server'
	const places = useDiskPlaces(owner && !remote)
	const [placeId, setPlaceId] = useState(SYSTEM_PLACE)
	// A pool that went away since the list was read goes back to this server's drive.
	const place = places.data?.some((p) => p.id === placeId) ? placeId : SYSTEM_PLACE
	const wired = wiredLan === true
	const lanOn = wired && lanIdentity
	const qc = useQueryClient()

	const nixosImage = os.familyId === 'nixos' || !!os.nixos
	const connectorOs = linuxConnectorOs(os.id)
	const wantsConnector = connectorOs && installConnector
	const windows = os.platform === 'windows'
	const accountOk = machineUsernameOk(username, windows)
	const passwordOk = password.length >= 1 && password.length <= 256 && !/[\u0000-\u001f\u007f]/.test(password)
	const needsAccount = os.requiresCredentials || wantsConnector
	const needsPassword = (os.requiresCredentials && !os.manualSetup) || wantsConnector
	const needsDisk = os.requiresDiskEncryption === true
	const diskOk = encryptionPassword.length >= 1 && encryptionPassword.length <= 256 && !/[\u0000-\u001f\u007f]/.test(encryptionPassword)
	const usernameOk = !needsAccount || accountOk
	const licenseOk = !os.requiresLicenseKey || /^[A-Z0-9]{5}(?:-[A-Z0-9]{5}){4}$/i.test(licenseKey.trim())
	const nameTaken = taken.has(name.trim().toLowerCase())
	const connectorNeedsAccount = wantsConnector && (!accountOk || !passwordOk)
	const canCreate = !!name.trim() && !nameTaken && usernameOk && (!needsPassword || passwordOk) && (!needsDisk || diskOk) && licenseOk && !action.isPending

	const create = async () => {
		setError('')
		haptic(12)
		try {
			const made = (await action.mutateAsync({
				path: 'machines.create',
				input: {
					name: name.trim(),
					osId: os.id,
					cores,
					memoryGb,
					diskSizeGb,
					monitors,
					arch: os.arch,
					...(host.id !== 'server' ? {hostId: host.id} : {}),
					...(owner && !remote ? placeInput(place) : {}),
					...(needsAccount ? {username: username.trim(), ...(needsPassword ? {password} : {})} : {}),
					...(needsDisk ? {encryptionPassword} : {}),
					...(os.requiresLicenseKey ? {licenseKey: licenseKey.trim().toUpperCase()} : {}),
					...(nixosImage && nixosConfig.trim() ? {nixosConfig} : {}),
					connector: wantsConnector,
					...(lanOn ? {lanIdentity: true} : {}),
				},
				done: `${name.trim()} is being created`,
			})) as {id?: string} | null
			if (made?.id) await saveChosenLook('guest', made.id, chosenLook, qc)
			onDone()
		} catch (e) {
			setError((e as Error).message)
		}
	}
	const look = osLook(os.familyId)

	return (
		<>
			<div className="sheet-head">
				<button className="icon-btn" style={{alignSelf: 'center'}} aria-label="Back" onClick={onBack}>
					<Icon name="back" size={18} stroke={2.2} />
				</button>
				<span className="vm-os" style={{width: 46, height: 46, borderRadius: 13, background: look.bg}}>
					<Icon name={look.icon} size={24} />
				</span>
				<div className="main">
					<h3>{baseName}</h3>
					<p>
						{os.version}
						{os.arch !== hostArch ? ' · emulated' : ''}
					</p>
				</div>
			</div>
			<div style={{overflowY: 'auto', flex: 1, margin: '0 -20px', padding: '0 20px 8px'}}>
				{error && (
					<div className="error shake" role="alert">
						<Icon name="alert" size={18} />
						{error}
					</div>
				)}
				<Field
					id="vm-name"
					label="Name"
					value={name}
					onChange={(e) => setName(e.target.value)}
					maxLength={64}
					error={nameTaken ? 'You already have a machine with this name.' : undefined}
				/>
				<LookPicker value={chosenLook} onChange={setChosenLook} icon="vm" bg={look.bg} />
				<div className="glass group" style={{borderRadius: 18, marginBottom: 16, '--inset': '16px'} as React.CSSProperties}>
					<MachineStepper label="CPU cores" value={cores} unit={cores === 1 ? 'core' : 'cores'} min={Math.min(profile.minCores, threads)} max={threads} onChange={setCores} />
					<MachineStepper label="Memory" value={memoryGb} unit="GB" min={Math.min(profile.minMemoryGb, maxMemoryGb)} max={Math.max(maxMemoryGb, 1)} onChange={setMemoryGb} />
					<MachineStepper label="Disk" value={diskSizeGb} unit="GB" min={disk.min} max={disk.max} next={(v, d) => nextDiskGb(v, d, disk)} onChange={setDisk} />
					<MachineStepper label="Monitors" value={monitors} unit={monitors === 1 ? 'monitor' : 'monitors'} min={1} max={4} onChange={setMonitors} />
				</div>
				<DriveSelect places={places.data} owner={owner} remote={remote} value={place} onChange={setPlaceId} sizeGb={diskSizeGb} />
				<div className="glass group" style={{borderRadius: 18, marginBottom: 16}}>
					<SwitchRow
						label="Own address on the network"
						sub={!wired ? LAN_WIFI : lanOn ? LAN_ON : LAN_OFF}
						on={lanOn}
						onChange={setLanIdentity}
						disabled={!wired || action.isPending}
					/>
				</div>
				{(os.requiresCredentials || wantsConnector) && (
					<>
						<Field
							id="vm-user"
							label="Username in the machine"
							autoCapitalize="off"
							autoCorrect="off"
							spellCheck={false}
							value={username}
							onChange={(e) => setUsername(e.target.value)}
							error={!accountOk && username !== '' ? machineUsernameHint(windows) : undefined}
						/>
						{needsPassword && (
							<Field
								id="vm-pass"
								label="Password in the machine"
								type="password"
								autoComplete="new-password"
								value={password}
								onChange={(e) => setPassword(e.target.value)}
								hint={
									windows
										? 'Used to sign in to Windows. It’s kept only in the installer’s answer file, which is deleted the first time you shut down or restart this machine here.'
										: os.requiresCredentials
											? `Used to sign in to ${os.name}. Only a scrambled (hashed) copy goes into the machine; This server doesn’t keep it.`
											: 'The connector installs as this account.'
								}
							/>
						)}
					</>
				)}
				{needsDisk && (
					<Field
						id="vm-disk-pass"
						label="Disk encryption password"
						type="password"
						autoComplete="new-password"
						value={encryptionPassword}
						onChange={(e) => setEncryptionPassword(e.target.value)}
						hint={`Typed when ${os.name} starts. It goes only into this install, and this server doesn’t keep it.`}
					/>
				)}
				{os.requiresLicenseKey && (
					<Field
						id="vm-key"
						label="Product key"
						autoCapitalize="characters"
						placeholder="XXXXX-XXXXX-XXXXX-XXXXX-XXXXX"
						value={licenseKey}
						onChange={(e) => setLicenseKey(e.target.value)}
					/>
				)}
				{nixosImage ? (
					<div className="field" style={{marginBottom: 16}}>
						<label htmlFor="vm-nixos-config">NixOS configuration</label>
						<textarea
							id="vm-nixos-config"
							className="mono"
							rows={12}
							value={nixosConfig}
							spellCheck={false}
							autoCapitalize="off"
							autoCorrect="off"
							disabled={action.isPending}
							onChange={(e) => setNixosConfig(e.target.value)}
						/>
						<div style={{display: 'flex', flexWrap: 'wrap', gap: 8, marginTop: 8}}>
							<button type="button" className="btn small" disabled={action.isPending} onClick={() => setNixosConfig(NIXOS_EXAMPLE_VM)}>
								Use example
							</button>
						</div>
						<span className="hint">Optional. Saved on this server and mounted into the VM; the guest applies it on boot.</span>
					</div>
				) : null}
				{connectorOs ? (
					<div className="glass group" style={{borderRadius: 18, marginBottom: 16}}>
						<Row icon="link" label="Install connector" sub="Joins this machine so its files can be used." trailing={<Switch on={installConnector} onChange={setInstallConnector} label="Install connector" disabled={action.isPending} />} />
					</div>
				) : (
					<p className="quiet" style={{margin: '0 4px 14px'}}>This operating system can’t run the connector. It runs on Linux with systemd or Alpine OpenRC.</p>
				)}
				{(() => {
					const note = os.familyId === 'modc-os'
						? 'An early test version of Up Linux with My Own Data Center in it. When the machine is running, open Desktop, choose Desktop or Server there, and answer its questions.'
						: os.manualSetup
							? 'This ISO boots its own installer. When the machine is running, open Desktop and install it there; afterwards it starts from its own disk.'
						: windows
							? 'Windows installs by itself with this account (about 20–40 minutes; it restarts a few times). It installs as Windows Pro without activation: enter your own key in Windows Settings → Activation.'
							: os.familyId === 'omarchy'
								? needsDisk
									? 'Omarchy installs by itself from its official ISO, with the disk encrypted. When it starts, type this disk password, then sign in with this username and password.'
									: 'Omarchy installs by itself from its official ISO. When it restarts, sign in with this username and password.'
								: os.variantName === 'Desktop'
									? 'The first start installs the desktop from the internet (10–30 minutes), then the machine restarts into it. Watch it on the Desktop.'
									: null
					return note ? (
						<p className="hint" style={{margin: '0 4px 14px', color: 'var(--muted)', fontSize: 13}}>
							{note}
						</p>
					) : null
				})()}
				{os.state !== 'downloaded' && (
					<p className="hint" style={{margin: '0 4px 14px', color: 'var(--muted)', fontSize: 13}}>
						{os.name} ({bytes(os.sizeMb * 1e6, 1)}) downloads first; the machine appears right away and shows its progress.
					</p>
				)}
			</div>
			{connectorNeedsAccount ? (
				<p className="quiet" style={{margin: '0 4px 10px'}}>Enter an account and password. The connector installs as that account.</p>
			) : null}
			<button className="btn primary block" onClick={create} disabled={!canCreate}>
				{action.isPending ? <span className="spinner" /> : <Icon name="sparkle" size={20} />}
				{action.isPending ? 'Creating…' : 'Create machine'}
			</button>
		</>
	)
}
