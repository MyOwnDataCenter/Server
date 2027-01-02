import {useEffect, useState, type CSSProperties} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {logout, query} from '../api'
import {DesktopKeyboard} from '../DesktopKeyboard'
import {PollPaceControl} from '../PollPaceControl'
import {ResourceBuffers} from '../ResourceBuffers'
import {ResourceScratch} from '../ResourceScratch'
import {connectSummary, useConnectStatus} from './Connect'
import {useSave} from './formSheet'
import {resetAssistantTurn} from '../assistantTurn'
import {resetDeskConfig} from '../desktop/config'
import {queryClearsOnSignOut} from '../signOutQueries'
import {useUser} from '../data'
import {Icon} from '../icons'
import {SERVER_FLEET_ID} from '../fleet/list'
import {isOwner} from '../isOwner'
import {useMachineAdmin} from '../machines/page/machineAdmin'
import {OptionsSection} from '../machines/page/OptionsSection'
import {MachineTabOrder} from '../machines/page/MachineTabOrder'
import {Fold} from '../fold'
import {Field, Group, Row, Segmented, Sheet, SheetHeader, Switch} from '../ui'
import {FactoryReset} from './machineHost'
import {TinyRow} from './TinyRow'
import {useClusterStatus, type ClusterStatus} from '../nodes'

const nodesSummary = (s?: ClusterStatus) => {
	if (!s) return undefined
	if (s.role === 'node') return `Node of ${s.main?.name ?? 'a main'}`
	const n = s.nodes?.length ?? 0
	return n ? `${n} node${n === 1 ? '' : 's'}` : 'None'
}

export function ServerSettings({onSignedOut, openPage}: {onSignedOut: () => void; openPage: (page: 'connect' | 'unraid' | 'proxmox' | 'nodes') => void}) {
	const user = useUser()
	const owner = isOwner(user.data)
	const qc = useQueryClient()
	const admin = useMachineAdmin(SERVER_FLEET_ID)
	const save = useSave()
	const prealpha = useQuery({
		queryKey: ['connect.prealpha'],
		queryFn: () => query<{on: boolean; locked: boolean}>('connect.prealpha'),
		enabled: owner,
		retry: false,
	})
	const connectShown = owner && prealpha.data?.on === true
	const connect = useConnectStatus(connectShown)
	const bootStart = useQuery({
		queryKey: ['system.bootStart'],
		queryFn: () => query<{startsAtBoot: boolean | null; diskLock?: {encrypted: boolean; unlocksItself: boolean} | null}>('system.bootStart'),
		enabled: owner,
		retry: false,
	})
	const cluster = useClusterStatus(owner)
	const diskWaits = !!bootStart.data?.diskLock?.encrypted && !bootStart.data.diskLock.unlocksItself

	if (!owner) return null
	return (
		<>
			<Group title="This server’s work">
				<Row icon="link" color="var(--accent)" label="MODC Cloud Connect" sub="Reach this server from anywhere, at your own address" value={connectShown ? connectSummary(connect.data) : 'Set up'} onClick={() => openPage('connect')} />
				<Row icon="server" color="var(--green)" label="Nodes" sub="Other MODC computers joined to this one" value={nodesSummary(cluster.data)} onClick={() => openPage('nodes')} />
				<Row icon="move" color="var(--orange, #f59e0b)" label="Move from Unraid" onClick={() => openPage('unraid')} />
				<Row icon="move" color="var(--orange, #f59e0b)" label="Move from Proxmox" sub="Virtual machines and containers" onClick={() => openPage('proxmox')} />
				<AlertsOut />
				{diskWaits && (
					<div className="row static update-error" role="alert">
						<span className="row-ico" style={{'--c': 'var(--orange, var(--peach))'} as CSSProperties}>
							<Icon name="key" size={19} />
						</span>
						<span className="main">
							<b style={{fontWeight: 600}}>Waits for the disk password after a restart</b>
							<span>
								This computer’s disk is encrypted. After a restart or power cut it stops at the disk password screen, before this server or remote access can start, so someone has to type it at the computer. To have it start by itself, set the disk to unlock with the computer’s TPM chip (it then unlocks only on this computer, as long as its startup isn’t changed).
							</span>
						</span>
					</div>
				)}
				{bootStart.data?.startsAtBoot === false ? (
					<div className="row static update-error" role="alert">
						<span className="row-ico" style={{'--c': 'var(--orange, var(--peach))'} as CSSProperties}>
							<Icon name="power" size={19} />
						</span>
						<span className="main">
							<b style={{fontWeight: 600}}>Doesn’t start after a restart</b>
							<span>After a restart or power cut, this server stays off until someone signs in on it. Turn this on for a server with no screen.</span>
						</span>
						<button
							className="btn small"
							disabled={save.isPending}
							onClick={() => save.mutate({path: 'system.enableBootStart', done: 'This server now starts after a restart', refresh: ['system.bootStart']})}
						>
							Turn on
						</button>
					</div>
				) : bootStart.data?.startsAtBoot === true ? (
					<Row icon="power" color="var(--green)" label="Starts after a restart" value="On" />
				) : null}
				<TinyRow />
			</Group>
			<section className="fold-section">
				<div className="section-head">
					<h2>More settings</h2>
				</div>
				<Fold id="settings-place" icon="pin" color="var(--blue)" label="Location and link speed" value={[admin.place.name, admin.linkSpeed.megabits ? `${admin.linkSpeed.megabits} Mb/s` : ''].filter(Boolean).join(' · ')}>
					<OptionsSection place={admin.place} linkSpeed={admin.linkSpeed} />
				</Fold>
				<Fold id="settings-pace" icon="clock" color="var(--teal)" label="Checking the computers" sub="How often computers are checked">
					<PollPaceControl kind="system" />
				</Fold>
				<Fold id="settings-buffers" icon="disk" color="var(--blue)" label="Resource buffers" sub="Disk and memory kept free">
					<ResourceBuffers />
				</Fold>
				<Fold id="settings-scratch" icon="disk" color="var(--teal)" label="Scratch" sub="Temporary working files">
					<ResourceScratch />
				</Fold>
				<Fold id="settings-tabs" icon="list" color="var(--mauve)" label="Machine tab order">
					<MachineTabOrder />
				</Fold>
				<DesktopKeyboard />
			</section>
			<Group title="Factory reset">
				<FactoryReset
					onDone={async () => {
						await logout().catch(() => {})
						qc.removeQueries({predicate: (q) => queryClearsOnSignOut(q.queryKey)})
						resetDeskConfig()
						resetAssistantTurn()
						onSignedOut()
					}}
				/>
			</Group>
		</>
	)
}

type AlertLevel = 'info' | 'warning' | 'critical'
type AlertDest = {id: string; label: string; needsUrl: boolean}
type AlertSettings = {kind: string | null; host: string; level: AlertLevel; resolved: boolean; on: boolean}
const ALERT_LEVELS: {id: AlertLevel; label: string}[] = [
	{id: 'warning', label: 'Warning and above'},
	{id: 'critical', label: 'Critical only'},
	{id: 'info', label: 'Everything'},
]
const ALERT_FALLBACK: AlertDest[] = [
	{id: 'ntfy', label: 'ntfy', needsUrl: true},
	{id: 'webhook', label: 'Webhook', needsUrl: true},
]

function AlertsOut() {
	const user = useUser()
	const [open, setOpen] = useState(false)
	if (!isOwner(user.data)) return null
	return (
		<>
			<Row icon="bell" color="var(--accent)" label="Alerts" sub="Send a warning to ntfy, a webhook, or a plugin" onClick={() => setOpen(true)} />
			<AlertsSheet open={open} onClose={() => setOpen(false)} />
		</>
	)
}

function AlertsSheet({open, onClose}: {open: boolean; onClose: () => void}) {
	const save = useSave()
	const settings = useQuery({queryKey: ['alertsOut.get'], queryFn: () => query<AlertSettings>('alertsOut.get'), enabled: open, retry: false})
	const plugins = useQuery({queryKey: ['alertsOut.plugins'], queryFn: () => query<AlertDest[]>('alertsOut.plugins'), enabled: open, retry: false})
	const listed = plugins.data ?? ALERT_FALLBACK
	const choices: AlertDest[] = [{id: 'off', label: 'Off', needsUrl: false}, ...listed]
	const [kind, setKind] = useState('off')
	const [level, setLevel] = useState<AlertLevel>('warning')
	const [resolved, setResolved] = useState(false)
	const [url, setUrl] = useState('')
	useEffect(() => {
		if (!open || !settings.data) return
		setKind(settings.data.kind || 'off')
		setLevel(settings.data.level || 'warning')
		setResolved(!!settings.data.resolved)
		setUrl('')
	}, [open, settings.data])
	const meta = choices.find((c) => c.id === kind)
	const needsUrl = kind !== 'off' && !!meta?.needsUrl
	const plugin = kind !== 'off' && kind !== 'ntfy' && kind !== 'webhook'
	const savedHost = settings.data?.host && kind === (settings.data.kind || 'off') ? settings.data.host : ''
	const addressHint = kind === 'ntfy' ? 'An ntfy topic, like https://ntfy.sh/my-topic' : kind === 'webhook' ? 'An https address. An address on this network may use http.' : undefined
	const inputOf = () => {
		if (kind === 'off') return {kind: null}
		const input: {kind: string; level: AlertLevel; resolved: boolean; url?: string} = {kind, level, resolved}
		if (needsUrl && url.trim()) input.url = url.trim()
		return input
	}
	const write = (done: string, after?: () => void) => save.mutate({path: 'alertsOut.set', input: inputOf(), done, refresh: ['alertsOut.get']}, {onSuccess: after})
	const sendTest = () => write('Alerts saved', () => save.mutate({path: 'alertsOut.test', done: 'Test sent'}))
	return (
		<Sheet open={open} onClose={onClose} label="Alerts">
			<SheetHeader icon={<Icon name="bell" size={22} />} title="Alerts" subtitle="Send a warning to ntfy, a webhook, or a plugin" onClose={onClose} />
			<Group title="Where they go" footer={plugin ? 'Off until you choose where they go. At most one message a minute. A plugin is a file on this server. It runs as this server’s user.' : 'Off until you choose where they go. At most one message a minute.'}>
				{choices.length <= 4 ? (
					<div style={{padding: '12px 12px 8px'}}>
						<Segmented label="Where alerts go" value={kind} options={choices.map(({id, label}) => ({id, label}))} onChange={setKind} />
					</div>
				) : (
					<div style={{padding: '12px 12px 0'}}>
						<Field
							id="alerts-where"
							label="Where alerts go"
							control={
								<select id="alerts-where" className="field" value={kind} onChange={(e) => setKind(e.target.value)}>
									{choices.map((c) => (
										<option key={c.id} value={c.id}>
											{c.label}
										</option>
									))}
								</select>
							}
						/>
					</div>
				)}
				{needsUrl && savedHost ? <p className="footer-note" style={{textAlign: 'left', margin: '4px 16px 8px'}}>Sending to {savedHost}</p> : null}
				{needsUrl && <Field id="alerts-address" label="Address" hint={addressHint} value={url} onChange={(e) => setUrl(e.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} autoComplete="off" inputMode="url" />}
			</Group>
			{kind !== 'off' && (
				<Group title="Which alerts" footer="Warning and above is the usual choice. Updates waiting stay out.">
					<div style={{padding: '12px 12px 8px'}}>
						<Segmented label="Which alerts" value={level} options={ALERT_LEVELS} onChange={setLevel} />
					</div>
					<Row icon="check" color="var(--green)" label="Also say when an alert clears" trailing={<Switch label="Also say when an alert clears" on={resolved} onChange={setResolved} />} />
				</Group>
			)}
			{kind !== 'off' && (
				<button type="button" className="btn block" disabled={save.isPending} onClick={sendTest}>
					Send a test
				</button>
			)}
			<button type="button" className="btn primary block" disabled={save.isPending} style={{marginTop: 6}} onClick={() => write(kind === 'off' ? 'Alerts are off' : 'Alerts saved')}>
				{save.isPending && <span className="spinner" />}
				Save
			</button>
		</Sheet>
	)
}
