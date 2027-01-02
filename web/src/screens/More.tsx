import {useRef, useState} from 'react'
import {serverPower} from '../power'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {diskAll, logout, mutate, query, type Wallpaper} from '../api'
import {SETTINGS_PAGE_STORAGE_KEY, openSettingsPage} from '../desktop/settingsPage'
import {netbootSummary, useNetboot} from './NetBoot'
import {safeSession} from '../safeStorage'
import {resetAssistantTurn} from '../assistantTurn'
import {resetDeskConfig} from '../desktop/config'
import {queryClearsOnSignOut} from '../signOutQueries'
import {useBootstrap, useCpu, useDisk, useMemory, useTemp, useUptime, useUser} from '../data'
import {useStatView} from '../fleet/StatRegion'
import {formatTemp} from '../fleet/temperatures'
import {Icon} from '../icons'
import {entrypointHost} from '../entrypointHost'
import {isOwner} from '../isOwner'
import {applyPrefsUpdate, prefsAfterPhotoUpload} from '../photoPrefs'
import {RADIO_SELECTOR, rovingKeyDown, rovingTabIndex} from '../roving'
import {ThemeChooser} from '../ThemeChooser'
import {ACCENTS, Card, Group, KV, Row, Segmented, VersionTag, bytes, customBackgroundUrl, duration, haptic, preparePhoto, useConfirm, useToast, type Prefs, type ThemeId} from '../ui'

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

export type SystemPlace = 'settings' | 'clips' | 'terminals' | 'network'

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
	const netboot = useNetboot(owner)
	const powerProfile = useQuery({
		queryKey: ['system.powerProfile'],
		queryFn: () => query<{profile: string; profiles: string[]}>('system.powerProfile'),
		enabled: owner,
		retry: false,
	})

	const power = async (kind: 'restart' | 'shutdown') => {
		await serverPower(kind, confirm, toast)
	}
	const setPowerProfile = async (profile: string) => {
		try {
			await mutate('system.setPowerProfile', {profile})
			await qc.invalidateQueries({queryKey: ['system.powerProfile']})
			toast(profile === 'power-saver' ? 'This server is using power saver' : profile === 'performance' ? 'This server is using performance' : 'This server is using balanced')
		} catch (e) {
			toast((e as Error).message, true)
		}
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
				<Group title="Open">
					<Row icon="clipboard" color="var(--teal)" label="Clip book" onClick={() => onOpen('clips')} />
					{owner && <Row icon="terminals" color="var(--green)" label="Orchestrator" onClick={() => onOpen('terminals')} />}
					{owner && <Row icon="disk" color="var(--peach)" label="Storage" value="Drives and pools" onClick={() => openSettingsPage('storage')} />}
					{owner && <Row icon="network" color="var(--blue)" label="Network map" onClick={() => onOpen('network')} />}
					{owner && <Row icon="network" color="var(--teal)" label="Network boot" value={netbootSummary(netboot.data)} onClick={() => openSettingsPage('netboot')} />}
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
					{owner && powerProfile.data?.profiles?.length ? (
						<div className="row static">
							<span className="main">
								<b>Power profile</b>
								<span>Balanced keeps an always-on server cooler. Performance holds higher clocks.</span>
							</span>
							<Segmented
								label="Power profile"
								value={powerProfile.data.profile}
								options={powerProfile.data.profiles.map((id) => ({id, label: id === 'power-saver' ? 'Power saver' : id === 'performance' ? 'Performance' : 'Balanced'}))}
								onChange={(profile) => void setPowerProfile(profile)}
							/>
						</div>
					) : null}
					<Row icon="restart" color="var(--peach)" label="Restart server" onClick={() => power('restart')} />
					<Row icon="power" color="var(--red)" label="Shut down server" onClick={() => power('shutdown')} />
				</Group>
			</section>
		</div>
	)
}
