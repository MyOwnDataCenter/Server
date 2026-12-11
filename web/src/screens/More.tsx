import {useEffect, useRef, useState, type CSSProperties} from 'react'
import {serverPower} from '../power'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {diskAll, logout, query, type Wallpaper} from '../api'
import {SETTINGS_PAGE_STORAGE_KEY, openSettingsPage} from '../desktop/settingsPage'
import {safeSession} from '../safeStorage'
import {PollPaceControl} from '../PollPaceControl'
import {connectSummary, useConnectStatus} from './Connect'
import {useSave} from './formSheet'
import {resetAssistantTurn} from '../assistantTurn'
import {resetDeskConfig} from '../desktop/config'
import {queryClearsOnSignOut} from '../signOutQueries'
import {useBootstrap, useCpu, useDisk, useMemory, useTemp, useUptime, useUser} from '../data'
import {useStatView} from '../fleet/StatRegion'
import {formatTemp} from '../fleet/temperatures'
import {Icon} from '../icons'
import {entrypointHost} from '../entrypointHost'
import {SERVER_FLEET_ID} from '../fleet/list'
import {isOwner} from '../isOwner'
import {useMachineAdmin} from '../machines/page/machineAdmin'
import {OptionsSection} from '../machines/page/OptionsSection'
import {applyPrefsUpdate, prefsAfterPhotoUpload} from '../photoPrefs'
import {RADIO_SELECTOR, rovingKeyDown, rovingTabIndex} from '../roving'
import {ThemeChooser} from '../ThemeChooser'
import {ACCENTS, Card, Field, Group, KV, Row, Segmented, Sheet, SheetHeader, Switch, VersionTag, bytes, customBackgroundUrl, duration, haptic, preparePhoto, useConfirm, useToast, type Prefs, type ThemeId} from '../ui'
import {FactoryReset} from './machineHost'

export function Appearance({prefs, setPrefs, wallpaper, onTheme}: {prefs: Prefs; setPrefs: (p: Prefs) => void; wallpaper?: Wallpaper | null; onTheme?: (id: ThemeId) => void}) {
	const toast = useToast()
	const fileRef = useRef<HTMLInputElement>(null)
	const [uploading, setUploading] = useState(false)
	const photo = customBackgroundUrl(prefs.backgroundVersion)
	const brand = wallpaper?.brandColorHsl ? `hsl(${wallpaper.brandColorHsl})` : 'hsl(24 90% 50%)'
	const photoBrand = prefs.customBrandHsl ? `hsl(${prefs.customBrandHsl})` : brand
	const accentPreview = prefs.theme === 'custom' ? photoBrand : brand

	const upload = async (file?: File | null) => {
		if (!file) return
		setUploading(true)
		try {
			const {blob, hsl} = await preparePhoto(file)
			const res = await fetch('/api/background', {method: 'POST', credentials: 'same-origin', headers: {'content-type': 'image/jpeg', 'x-omarchy-server': '1'}, body: blob})
			const body = await res.json().catch(() => null)
			if (!res.ok) throw new Error(body?.error?.message ?? 'Upload failed')
			applyPrefsUpdate(setPrefs, (latest) => ({...prefsAfterPhotoUpload(latest, {hsl, backgroundVersion: body.prefs.backgroundVersion ?? null}, {setThemeCustom: true}), pictureTheme: 'custom' as const}))
			onTheme?.('custom')
			toast('Background saved')
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setUploading(false)
			if (fileRef.current) fileRef.current.value = ''
		}
	}
	return (
		<Card>
			<input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => upload(e.target.files?.[0])} />
			<ThemeChooser
				prefs={prefs}
				setPrefs={setPrefs}
				wallpaperBrand={brand}
				photo={photo}
				uploading={uploading}
				onPickPhoto={() => fileRef.current?.click()}
				onTheme={onTheme}
			/>
			<div className="section-head" style={{margin: '18px 0 6px'}}>
				<h2>Accent</h2>
			</div>
			<div className="accents" role="radiogroup" aria-label="Accent color" onKeyDown={(e) => rovingKeyDown(e, RADIO_SELECTOR)}>
				{ACCENTS.map((a, ai) => (
					<button
						key={a}
						role="radio"
						aria-checked={prefs.accent === a}
						tabIndex={rovingTabIndex(prefs.accent === a, ai, ACCENTS.includes(prefs.accent))}
						aria-label={a === 'wallpaper' ? 'Match background' : a}
						className={`accent-btn${prefs.accent === a ? ' on' : ''}`}
						style={{background: a === 'wallpaper' ? accentPreview : `var(--${a})`}}
						onClick={() => {
							haptic(6)
							setPrefs({...prefs, accent: a})
						}}
					>
						{a === 'wallpaper' && <Icon name="wallpaper" size={18} />}
					</button>
				))}
			</div>
		</Card>
	)
}

export type SystemPlace = 'settings' | 'clips' | 'terminals'

// Phone and desktop both render this page. The owner sees Orchestrator.
export function More({prefs, setPrefs, onSignedOut, onOpen}: {prefs: Prefs; setPrefs: (p: Prefs) => void; onSignedOut: () => void; onOpen: (place: SystemPlace) => void}) {
	const boot = useBootstrap()
	const user = useUser()
	const {tempUnit} = useStatView()
	const cpu = useCpu()
	const mem = useMemory()
	const disk = useDisk()
	const temp = useTemp()
	const uptime = useUptime()
	const space = disk.data ? diskAll(disk.data) : null
	const diskTotal = space?.total ?? 0
	const confirm = useConfirm()
	const toast = useToast()
	const qc = useQueryClient()
	const owner = isOwner(user.data)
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
	const diskWaits = !!bootStart.data?.diskLock?.encrypted && !bootStart.data.diskLock.unlocksItself

	const power = async (kind: 'restart' | 'shutdown') => {
		await serverPower(kind, confirm, toast)
	}
	const finishSignOut = async () => {
		try {
			await logout()
		} catch (e) {
			toast((e as Error).message, true)
			return
		}
		qc.removeQueries({predicate: (q) => queryClearsOnSignOut(q.queryKey)})
		resetDeskConfig()
		resetAssistantTurn()
		onSignedOut()
	}
	const signOut = async () => {
		const ok = await confirm({title: 'Sign out?', body: 'This device is signed out and removed from your server’s devices.', confirm: 'Sign out', icon: 'signout'})
		if (!ok) return
		await finishSignOut()
	}

	return (
		<div className="stagger">
			<div>
				<h1 className="title">System</h1>
				<p className="subtitle">{boot.server?.device ?? 'server'}</p>
			</div>
			<section>
				<div className="section-head">
					<h2>This server</h2>
				</div>
				<KV
					rows={[
						['Device', boot.server?.device ?? '–'],
						['Address', entrypointHost(boot.server) || boot.server?.host || '–'],
						['MODC', <VersionTag version={boot.server?.version} info={boot.server} />],
						['Up time', duration(uptime.data)],
					]}
				/>
				<div className="section-head">
					<h2>How it’s doing</h2>
				</div>
				<Card>
					<div className="facts" style={{marginTop: 0}}>
						<span className="fact">
							<Icon name="cpu" size={15} />
							Processor {cpu.data ? `${Math.round(cpu.data.totalUsed)}%` : '–'}
						</span>
						<span className="fact">
							<Icon name="memory" size={15} />
							Memory {mem.data ? `${bytes(mem.data.totalUsed, 1, 1024)} of ${bytes(mem.data.size, 0, 1024)}` : '–'}
						</span>
						<span className="fact">
							<Icon name="disk" size={15} />
							Disk {space ? `${bytes(space.used, 1)} of ${bytes(diskTotal, 0)}` : '–'}
						</span>
						{temp.data?.temperature != null && (
							<span className="fact">
								<Icon name="thermo" size={15} />
								{formatTemp(temp.data.temperature, tempUnit)}
							</span>
						)}
					</div>
				</Card>
				{owner && (
					<>
						<div className="section-head">
							<h2>Place and link</h2>
						</div>
						<OptionsSection place={admin.place} linkSpeed={admin.linkSpeed} />
						<PollPaceControl kind="system" />
						<Group title="This server’s work">
							<Row icon="link" color="var(--accent)" label="MODC Cloud Connect" sub="Reach this server from anywhere, at your own address" value={connectShown ? connectSummary(connect.data) : 'Set up'} onClick={() => openSettingsPage('connect')} />
							<Row icon="move" color="var(--orange, #f59e0b)" label="Move from Unraid" onClick={() => openSettingsPage('unraid')} />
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
						</Group>
					</>
				)}
				<Group title="Open">
					<Row icon="clipboard" color="var(--teal)" label="Clip book" onClick={() => onOpen('clips')} />
					{owner && <Row icon="terminals" color="var(--green)" label="Orchestrator" onClick={() => onOpen('terminals')} />}
					<Row
						icon="settings"
						color="#8e8e93"
						label="Settings"
						onClick={() => {
							safeSession.remove(SETTINGS_PAGE_STORAGE_KEY)
							onOpen('settings')
						}}
					/>
				</Group>
				<Group title="This device">
					<Row icon="open" color="var(--blue)" label="Open this server" href={boot.server?.url} />
					<Row icon="signout" color="#8e8e93" label="Sign out of this device" onClick={signOut} />
				</Group>
				<Group title="Power">
					<Row icon="restart" color="var(--peach)" label="Restart server" onClick={() => power('restart')} />
					<Row icon="power" color="var(--red)" label="Shut down server" onClick={() => power('shutdown')} />
				</Group>
				{owner && (
					<Group title="Factory reset">
						<FactoryReset
							onDone={async () => {
								// The reset already ended the session. Logout may answer 401; still leave the signed-in page.
								await logout().catch(() => {})
								qc.removeQueries({predicate: (q) => queryClearsOnSignOut(q.queryKey)})
								resetDeskConfig()
								resetAssistantTurn()
								onSignedOut()
							}}
						/>
					</Group>
				)}
			</section>
		</div>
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

// Owner only. Members do not see where alerts go.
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
