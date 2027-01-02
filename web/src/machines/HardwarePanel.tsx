import {useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import {query, type OsImage} from '../api'
import {Icon} from '../icons'
import {RADIO_SELECTOR, rovingKeyDown, rovingTabIndex} from '../roving'
import {haptic, useConfirm} from '../ui'
import {useUser} from '../data'
import {isOwner} from '../isOwner'
import {BUS_LABEL, CACHE_LABEL, CPU_LABEL, NIC_LABEL, VIDEO_LABEL, driveName, mib, useMachineAction, useNode, type Drive, type MachineDetails} from './api'
import {formatServerDiskGb} from './formatServerDisk'
import {DriveSelect, useDiskPlaces} from './DrivePicker'
import {placeInput, SYSTEM_PLACE} from './drives'
import {Actions, Field, PendingBanner, Row, Rows, Toggle, stopped} from './panelKit'

const useIsos = () =>
	useQuery({
		queryKey: ['machines.media'],
		queryFn: async () => {
			const [local, images] = await Promise.all([query<OsImage[]>('machines.localIsos').catch(() => []), query<(OsImage & {manualSetup?: boolean})[]>('machines.osImages').catch(() => [])])
			return [...local.map((i) => ({id: i.id, label: `${i.id.slice('local:'.length)}`})), ...images.filter((i) => i.state === 'downloaded' && i.manualSetup === false).map((i) => ({id: i.id, label: `${i.name} ${i.version} (downloaded)`}))]
		},
		staleTime: 30_000,
	})

export function HardwarePanel({d}: {d: MachineDetails}) {
	const node = useNode(d.id)
	const action = useMachineAction()
	const [open, setOpen] = useState<string | null>(null)
	const h = d.hardware
	const ownAddress = d.networkMode === 'bridged'
	const toggle = (k: string) => (haptic(5), setOpen(open === k ? null : k))
	const save = (path: string, input: Record<string, unknown>, done: string) => action.mutate({path, input: {id: d.id, ...input}, done}, {onSuccess: () => setOpen(null)})
	const threads = node.data?.threads ?? 64
	const maxMem = node.data ? Math.max(512, node.data.memoryTotalMb - 512) : 65536
	const manyDisplays = (node.data?.multiHeadModels ?? ['virtio', 'qxl']).includes(h.video)
	const o = d.options
	const flag = (k: 'agent' | 'tablet' | 'acpi' | 'kvm' | 'bootMenu', label: string, note: string) => (
		<Toggle label={label} note={note} on={!!o[k]} disabled={action.isPending} onChange={(v) => action.mutate({path: 'machines.updateOptions', input: {id: d.id, [k]: v}, done: `${label} ${v ? 'on' : 'off'}`})} />
	)
	return (
		<div className="mx-panel">
			<PendingBanner d={d} />
			<div className="mx-toolbar">
				<button type="button" className="btn small" onClick={() => toggle('add-disk')}>
					<Icon name="plus" size={15} /> Hard disk
				</button>
				<button type="button" className="btn small" onClick={() => toggle('add-cd')}>
					<Icon name="disc" size={15} /> CD/DVD drive
				</button>
			</div>
			{open === 'add-disk' && <AddDisk d={d} onDone={() => setOpen(null)} />}
			{open === 'add-cd' && (
				<div className="mx-edit standalone">
					<p className="muted">Adds an empty CD/DVD drive. {stopped(d) ? '' : `Shut down ${d.name} first.`}</p>
					<Actions onCancel={() => setOpen(null)} label="Add drive" disabled={!stopped(d)} saving={action.isPending} onSave={() => save('machines.addCdrom', {}, 'CD/DVD drive added')} />
				</div>
			)}
			<Rows>
				<Row icon="memory" label="Memory" value={mib(h.memoryMb)} open={open === 'memory'} onClick={() => toggle('memory')}>
					<MemoryEdit value={h.memoryMb} max={maxMem} onCancel={() => setOpen(null)} saving={action.isPending} onSave={(memoryMb) => save('machines.updateHardware', {memoryMb}, `Memory set to ${mib(memoryMb)}`)} />
				</Row>
				<Row icon="cpu" label="Processors" value={`${h.sockets * h.cores} (${h.sockets} socket${h.sockets > 1 ? 's' : ''}, ${h.cores} core${h.cores > 1 ? 's' : ''}) [${h.cpuType}]`} open={open === 'cpu'} onClick={() => toggle('cpu')}>
					<CpuEdit h={h} threads={threads} types={node.data?.cpuTypes ?? ['host', 'host-model', 'max', 'qemu64']} onCancel={() => setOpen(null)} saving={action.isPending} onSave={(v) => save('machines.updateHardware', v, 'Processors updated')} />
				</Row>
				<Row icon="settings" label="BIOS" value={h.firmware === 'efi' ? 'OVMF (UEFI)' : 'SeaBIOS'} open={open === 'bios'} onClick={() => toggle('bios')}>
					<ChoiceEdit
						value={h.firmware}
						options={[
							{id: 'bios', label: 'SeaBIOS (legacy BIOS)'},
							{id: 'efi', label: 'OVMF (UEFI)'},
						]}
						warning="An installed system usually only boots with the firmware it was installed with."
						onCancel={() => setOpen(null)}
						saving={action.isPending}
						onSave={(firmware) => save('machines.updateHardware', {firmware}, 'Firmware changed')}
					/>
				</Row>
				<Row icon="window" label="Display" value={VIDEO_LABEL[h.video] ?? h.video} open={open === 'video'} onClick={() => toggle('video')}>
					<ChoiceEdit
						value={h.video}
						options={(node.data?.videoModels ?? ['vga', 'none']).map((v) => ({id: v, label: VIDEO_LABEL[v] ?? v}))}
						warning="Only adapters this server’s QEMU has are listed. “None” leaves Desktop blank."
						onCancel={() => setOpen(null)}
						saving={action.isPending}
						onSave={(video) => save('machines.updateHardware', {video}, 'Display changed')}
					/>
				</Row>
				<Row icon="window" label="Monitors" value={String(h.monitors ?? 1)} open={open === 'monitors'} onClick={() => toggle('monitors')}>
					<ChoiceEdit
						value={String(h.monitors ?? 1)}
						options={[1, 2, 3, 4].map((n) => ({id: String(n), label: n === 1 ? '1 monitor' : `${n} monitors`}))}
						warning={stopped(d) ? (manyDisplays ? 'Each monitor is its own display. On the desktop, each opens in its own window. On a phone, tabs switch them.' : 'This display can only show one monitor. Choose a display that can show more than one, then add monitors.') : `Shut ${d.name} down first. A running machine can’t gain or lose a monitor.`}
						saveDisabled={!stopped(d)}
						onCancel={() => setOpen(null)}
						saving={action.isPending}
						onSave={(monitors) => save('machines.updateHardware', {monitors: Number(monitors)}, monitors === '1' ? '1 monitor' : `${monitors} monitors`)}
					/>
				</Row>
				<Row icon="server" label="Machine" value={h.machineType === 'pc' ? 'i440fx' : 'q35'} open={open === 'machine'} onClick={() => toggle('machine')}>
					<ChoiceEdit
						value={h.machineType}
						options={[
							{id: 'q35', label: 'q35 (modern PCIe, the default)'},
							{id: 'pc', label: 'i440fx (older PCI, for old systems)'},
						]}
						warning="Changing the chipset can make an installed system look for different hardware."
						onCancel={() => setOpen(null)}
						saving={action.isPending}
						onSave={(machineType) => save('machines.updateHardware', {machineType}, 'Machine type changed')}
					/>
				</Row>
				{h.disks.map((x) => (
					<Row key={x.id} icon={x.device === 'cdrom' ? 'disc' : 'disk'} label={driveName(x)} value={driveValue(x)} open={open === `drive:${x.id}`} onClick={() => toggle(`drive:${x.id}`)}>
						<DriveEdit d={d} drive={x} onDone={() => setOpen(null)} />
					</Row>
				))}
				<Row icon="network" label="Network device" value={`${NIC_LABEL[h.nic]?.split(' (')[0] ?? h.nic}, ${h.mac}${h.linkDown ? ', disconnected' : ''}`} open={open === 'nic'} onClick={() => toggle('nic')}>
					<NicEdit h={h} models={node.data?.nicModels ?? ['virtio', 'e1000e', 'e1000', 'rtl8139']} onCancel={() => setOpen(null)} saving={action.isPending} onSave={(v) => save('machines.updateHardware', v, 'Network device updated')} />
				</Row>
				<Row icon="network" label="Address" value={ownAddress ? 'Its own, on your network' : 'This server’s'} open={open === 'address'} onClick={() => toggle('address')}>
					<AddressEdit d={d} onCancel={() => setOpen(null)} saving={action.isPending} onSave={(lanIdentity) => save('machines.updateHardware', {lanIdentity}, lanIdentity ? `${d.name} gets its own address` : `${d.name} uses this server’s address`)} />
				</Row>
			</Rows>
			<div className="mx-flags">
				{flag('agent', 'QEMU Guest Agent', 'Lets the server read the machine’s IP addresses and shut it down cleanly. Install qemu-guest-agent inside it.')}
				{flag('tablet', 'Use tablet for pointer', 'The mouse follows your pointer exactly on the Desktop.')}
				{flag('acpi', 'ACPI support', 'Needed for Shut down to work. Turn off only for very old systems.')}
				{flag('kvm', 'KVM hardware virtualization', 'Much faster. Turn off only to troubleshoot.')}
				{flag('bootMenu', 'Boot menu', 'Shows the firmware’s boot menu for 3 seconds at start (press Esc or F12).')}
			</div>
			<p className="muted mx-foot">Hardware-level options apply at the machine’s next start.</p>
			<p className="muted mx-foot">
				Changes made while {d.name} runs apply at its next start (Restart here applies them).{' '}
				{ownAddress ? 'The machine is on your network directly.' : 'Networking is user-mode (passt): the machine shares the server’s address, so use Port forwarding to reach services inside it, or give it its own address.'}
			</p>
		</div>
	)
}
const driveValue = (x: Drive) =>
	x.device === 'cdrom'
		? `${x.media ?? 'empty'} (${x.bus.toUpperCase()})`
		: `${x.sizeGb !== null ? `${x.sizeGb} GB` : '–'}, ${BUS_LABEL[x.bus] ?? x.bus}${x.cache !== 'default' ? `, cache ${x.cache}` : ''}${x.discard === false ? '' : ', discard'}${x.drive && !x.drive.system ? `, on ${x.drive.name}${x.drive.connected ? '' : ' (not connected)'}` : ''}`

function MemoryEdit({value, max, onCancel, onSave, saving}: {value: number; max: number; onCancel: () => void; onSave: (mb: number) => void; saving: boolean}) {
	const [v, setV] = useState(String(value))
	const n = Number(v)
	const ok = Number.isInteger(n) && n >= 256 && n <= max
	return (
		<>
			<Field label="Memory (MiB)" hint={`256 to ${max} MiB. ${ok ? `= ${mib(n)}` : ''}`}>
				<input inputMode="numeric" value={v} onChange={(e) => setV(e.target.value.replace(/\D/g, '').slice(0, 7))} />
			</Field>
			<div className="mx-chips">
				{[512, 1024, 2048, 4096, 8192, 16384].filter((x) => x <= max).map((x) => (
					<button type="button" key={x} className={`chip${n === x ? ' on' : ''}`} onClick={() => setV(String(x))}>
						{mib(x)}
					</button>
				))}
			</div>
			<Actions onCancel={onCancel} onSave={() => onSave(n)} saving={saving} disabled={!ok || n === value} />
		</>
	)
}
function CpuEdit({h, threads, types, onCancel, onSave, saving}: {h: MachineDetails['hardware']; threads: number; types: string[]; onCancel: () => void; onSave: (v: {sockets: number; cores: number; cpuType: string}) => void; saving: boolean}) {
	const [sockets, setSockets] = useState(h.sockets)
	const [cores, setCores] = useState(h.cores)
	const [cpuType, setType] = useState(h.cpuType)
	const ok = sockets * cores <= threads
	return (
		<>
			<div className="mx-grid2">
				<Field label="Sockets">
					<select value={sockets} onChange={(e) => setSockets(Number(e.target.value))}>
						{[1, 2, 3, 4].map((n) => (
							<option key={n}>{n}</option>
						))}
					</select>
				</Field>
				<Field label="Cores per socket">
					<select value={cores} onChange={(e) => setCores(Number(e.target.value))}>
						{Array.from({length: threads}, (_, i) => i + 1).map((n) => (
							<option key={n}>{n}</option>
						))}
					</select>
				</Field>
			</div>
			<Field label="Type" hint={`Total: ${sockets * cores} of the server’s ${threads} threads.`}>
				<select value={cpuType} onChange={(e) => setType(e.target.value)}>
					{types.map((t) => (
						<option key={t} value={t}>
							{CPU_LABEL[t] ?? t}
						</option>
					))}
				</select>
			</Field>
			{!ok && <p className="mx-warn">More than the server has.</p>}
			<Actions onCancel={onCancel} onSave={() => onSave({sockets, cores, cpuType})} saving={saving} disabled={!ok} />
		</>
	)
}
function ChoiceEdit({value, options, warning, onCancel, onSave, saving, saveDisabled = false}: {value: string; options: {id: string; label: string}[]; warning?: string; onCancel: () => void; onSave: (v: string) => void; saving: boolean; saveDisabled?: boolean}) {
	const [v, setV] = useState(value)
	return (
		<>
			<div className="mx-choices" role="radiogroup" onKeyDown={(e) => rovingKeyDown(e, RADIO_SELECTOR)}>
				{options.map((o, index) => (
					<button type="button" key={o.id} role="radio" aria-checked={v === o.id} tabIndex={rovingTabIndex(v === o.id, index, options.some((x) => x.id === v))} className={`mx-choice${v === o.id ? ' on' : ''}`} onClick={() => setV(o.id)}>
						<i />
						{o.label}
					</button>
				))}
			</div>
			{warning && <p className="muted mx-small">{warning}</p>}
			<Actions onCancel={onCancel} onSave={() => onSave(v)} saving={saving} disabled={saveDisabled || v === value} />
		</>
	)
}
function NicEdit({h, models, onCancel, onSave, saving}: {h: MachineDetails['hardware']; models: string[]; onCancel: () => void; onSave: (v: {nic: string; mac: string; linkDown: boolean}) => void; saving: boolean}) {
	const [nic, setNic] = useState(h.nic)
	const [mac, setMac] = useState(h.mac)
	const [linkDown, setLinkDown] = useState(h.linkDown)
	const ok = /^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac) && !(parseInt(mac.slice(0, 2), 16) & 1)
	const random = () => setMac(`52:54:00:${Array.from({length: 3}, () => Math.floor(Math.random() * 256).toString(16).padStart(2, '0')).join(':')}`)
	return (
		<>
			<Field label="Model">
				<select value={nic} onChange={(e) => setNic(e.target.value)}>
					{models.map((m) => (
						<option key={m} value={m}>
							{NIC_LABEL[m] ?? m}
						</option>
					))}
				</select>
			</Field>
			<Field label="MAC address">
				<span className="mx-inline">
					<input className="mono" value={mac} onChange={(e) => setMac(e.target.value.toLowerCase().slice(0, 17))} />
					<button type="button" className="btn small" onClick={random}>
						New
					</button>
				</span>
			</Field>
			<Toggle label="Disconnect" note="Like unplugging the network cable." on={linkDown} onChange={setLinkDown} />
			{!ok && <p className="mx-warn">Enter a unicast MAC address like 52:54:00:12:34:56.</p>}
			<Actions onCancel={onCancel} onSave={() => onSave({nic, mac, linkDown})} saving={saving} disabled={!ok} />
		</>
	)
}
function AddressEdit({d, onCancel, onSave, saving}: {d: MachineDetails; onCancel: () => void; onSave: (own: boolean) => void; saving: boolean}) {
	const now = d.networkMode === 'bridged'
	const [own, setOwn] = useState(now)
	const owner = isOwner(useUser().data)
	return (
		<>
			<Toggle
				label="Own address on the network"
				note={own ? 'Your router gives it an address, like any other device. Everything on your network reaches it, except this server itself.' : 'It shares this server’s address. Other devices only reach the ports you forward.'}
				on={own}
				disabled={!owner || !stopped(d)}
				onChange={setOwn}
			/>
			{!owner ? <p className="mx-warn">Only the server’s owner can change this.</p> : !stopped(d) ? <p className="mx-warn">Shut {d.name} down first.</p> : own && !now ? <p className="muted">This server needs a wired connection for it. Forwarded ports are not used while it is on.</p> : null}
			<Actions onCancel={onCancel} onSave={() => onSave(own)} saving={saving} disabled={!owner || !stopped(d) || own === now} />
		</>
	)
}
function AddDisk({d, onDone}: {d: MachineDetails; onDone: () => void}) {
	const node = useNode(d.id)
	const action = useMachineAction()
	const [size, setSize] = useState('32')
	const [bus, setBus] = useState('virtio')
	const [cache, setCache] = useState('default')
	const [discard, setDiscard] = useState(true)
	const owner = isOwner(useUser().data)
	// Only disks on this server say which drive they're on.
	const remote = !d.hardware.disks.some((x) => x.drive)
	const places = useDiskPlaces(owner && !remote)
	const [placeId, setPlaceId] = useState(SYSTEM_PLACE)
	const place = places.data?.some((p) => p.id === placeId) ? placeId : SYSTEM_PLACE
	const n = Number(size)
	const ok = Number.isInteger(n) && n >= 1 && n <= 4096
	return (
		<div className="mx-edit standalone">
			<div className="mx-grid2">
				<Field label="Size (GB)" hint={node.data?.storage ? `${formatServerDiskGb(node.data.storage.freeGb)} free on the server` : undefined}>
					<input inputMode="numeric" value={size} onChange={(e) => setSize(e.target.value.replace(/\D/g, '').slice(0, 4))} />
				</Field>
				<Field label="Bus">
					<select value={bus} onChange={(e) => setBus(e.target.value)}>
						{(node.data?.diskBuses ?? ['virtio', 'sata', 'scsi', 'ide']).map((b) => (
							<option key={b} value={b}>
								{BUS_LABEL[b] ?? b}
							</option>
						))}
					</select>
				</Field>
			</div>
			<Field label="Cache">
				<select value={cache} onChange={(e) => setCache(e.target.value)}>
					{(node.data?.diskCaches ?? Object.keys(CACHE_LABEL)).map((c) => (
						<option key={c} value={c}>
							{CACHE_LABEL[c] ?? c}
						</option>
					))}
				</select>
			</Field>
			<DriveSelect id="vm-add-drive" places={places.data} owner={owner} remote={remote} value={place} onChange={setPlaceId} sizeGb={n} />
			<Toggle label="Discard" note="Frees space on the server when files are deleted inside the machine (TRIM)." on={discard} onChange={setDiscard} />
			<p className="muted mx-small">The disk is thin-provisioned: it only takes the space actually written. {stopped(d) ? '' : 'It appears inside the machine after its next start.'}</p>
			<Actions
				onCancel={onDone}
				label="Add disk"
				saving={action.isPending}
				disabled={!ok}
				onSave={() => action.mutate({path: 'machines.addDisk', input: {id: d.id, sizeGb: n, bus, cache, discard, ...(owner && !remote ? placeInput(place) : {})}, done: `${n} GB disk added`}, {onSuccess: onDone})}
			/>
		</div>
	)
}
function DriveEdit({d, drive, onDone}: {d: MachineDetails; drive: Drive; onDone: () => void}) {
	const node = useNode(d.id)
	const action = useMachineAction()
	const confirm = useConfirm()
	const isos = useIsos()
	const [bus, setBus] = useState(drive.bus)
	const [cache, setCache] = useState(drive.cache)
	const [discard, setDiscard] = useState(drive.discard !== false)
	const [size, setSize] = useState(String(Math.ceil((drive.sizeGb ?? 0) + 1)))
	const [iso, setIso] = useState('')
	const run = (path: string, input: Record<string, unknown>, done: string) => action.mutate({path, input: {id: d.id, diskId: drive.id, ...input}, done}, {onSuccess: onDone})
	const remove = async () => {
		const inside = drive.inMachineFolder && drive.device === 'disk'
		const ok = await confirm({
			title: `Remove ${driveName(drive).toLowerCase()}?`,
			body: inside ? 'The drive is detached and its disk image deleted, with everything on it. This can’t be undone.' : 'The drive is removed from the machine. No file is deleted.',
			confirm: inside ? 'Remove and delete' : 'Remove',
			danger: true,
			icon: 'trash',
		})
		if (ok) run('machines.removeDisk', {deleteFile: inside}, 'Drive removed')
	}
	if (drive.device === 'cdrom')
		return (
			<>
				<p className="muted mx-small">
					{drive.role === 'seed'
						? 'Holds cloud-init’s setup for this machine (edit it under Cloud-Init).'
						: drive.role === 'answer'
							? 'Windows Setup’s answer file; removed automatically after the first shutdown.'
							: `Currently: ${drive.media ?? 'empty'}. Put in one of the .iso files from your Home folder, or a downloaded installer.`}
				</p>
				{!drive.role && (
					<>
						<Field label="Media">
							<select value={iso} onChange={(e) => setIso(e.target.value)}>
								<option value="">Choose an ISO…</option>
								{(isos.data ?? []).map((i) => (
									<option key={i.id} value={i.id}>
										{i.label}
									</option>
								))}
							</select>
						</Field>
						<div className="mx-actions">
							{drive.media && (
								<button type="button" className="btn small" disabled={action.isPending} onClick={() => run('machines.setMedia', {iso: null}, 'Ejected')}>
									Eject
								</button>
							)}
							<button type="button" className="btn small primary" disabled={!iso || action.isPending} onClick={() => run('machines.setMedia', {iso}, 'Media inserted')}>
								Insert
							</button>
						</div>
					</>
				)}
				<div className="mx-actions left">
					<button type="button" className="btn small danger" disabled={!stopped(d) || action.isPending} onClick={remove} title={stopped(d) ? undefined : `Shut down ${d.name} first`}>
						<Icon name="trash" size={14} /> Remove drive
					</button>
				</div>
			</>
		)
	const n = Number(size)
	return (
		<>
			<div className="mx-grid2">
				<Field label="Bus">
					<select value={bus} onChange={(e) => setBus(e.target.value as Drive['bus'])}>
						{(node.data?.diskBuses ?? ['virtio', 'sata', 'scsi', 'ide']).map((b) => (
							<option key={b} value={b}>
								{BUS_LABEL[b] ?? b}
							</option>
						))}
					</select>
				</Field>
				<Field label="Cache">
					<select value={cache} onChange={(e) => setCache(e.target.value)}>
						{(node.data?.diskCaches ?? Object.keys(CACHE_LABEL)).map((c) => (
							<option key={c} value={c}>
								{CACHE_LABEL[c] ?? c}
							</option>
						))}
					</select>
				</Field>
			</div>
			<Toggle label="Discard" note="TRIM: give freed space back to the server." on={discard} onChange={setDiscard} />
			{bus !== drive.bus && <p className="mx-warn">An installed system may not find its disk on a different bus (Windows especially).</p>}
			<Actions onCancel={onDone} saving={action.isPending} disabled={bus === drive.bus && cache === drive.cache && discard === (drive.discard !== false)} onSave={() => run('machines.updateDisk', {bus, cache, discard}, 'Disk updated')} />
			<hr className="mx-hr" />
			<Field label="Resize to (GB)" hint={`Disks only grow. Now ${drive.sizeGb ?? '?'} GB; ${d.state === 'running' ? 'grows live, then extend the partition inside the machine.' : 'extend the partition inside the machine afterwards.'}`}>
				<span className="mx-inline">
					<input inputMode="numeric" value={size} onChange={(e) => setSize(e.target.value.replace(/\D/g, '').slice(0, 4))} />
					<button type="button" className="btn small" disabled={!(n > (drive.sizeGb ?? 0) && n <= 4096) || action.isPending} onClick={() => run('machines.resizeDisk', {sizeGb: n}, `Disk is now ${n} GB`)}>
						Resize
					</button>
				</span>
			</Field>
			<div className="mx-actions left">
				<button type="button" className="btn small danger" disabled={!stopped(d) || action.isPending} onClick={remove} title={stopped(d) ? undefined : `Shut down ${d.name} first`}>
					<Icon name="trash" size={14} /> Remove disk
				</button>
				{!stopped(d) && <span className="muted mx-small">Shut down to remove.</span>}
			</div>
		</>
	)
}

