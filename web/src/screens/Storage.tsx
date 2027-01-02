import {useId, useState, type CSSProperties, type ReactNode} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query, type DiskUsage} from '../api'
import {useUser} from '../data'
import {FilterBar} from '../FilterBar'
import {poweredOnText} from '../plural'
import {queryProblem, useBrowserOnline} from '../connection'
import {Icon} from '../icons'
import {POOL_NOT_MOUNTED, poolLayoutWords} from '../poolLayout'
import {poolCheckText, storageDrivesView, storageStatusMessage} from '../storageList'
import {nextStorageFilter, poolUnhealthy, storageSlots, visibleStorage, type StorageFact, type StorageFilter} from '../storageFilter'
import {ZFS_INSTALL_COMMAND, poolCreatedToast, poolFilesLine, poolImportedToast, poolPlace} from './storageCopy'
import {canFormat, canMount, canUnmount, formatConfirmToken, formatPhraseMatches, type FormatKind} from '../storageTools'
import {useStatView} from '../fleet/StatRegion'
import {formatTemp} from '../fleet/temperatures'
import {Card, Field, KV, Segmented, Sheet, SheetHeader, bytes, haptic, useConfirm, useToast} from '../ui'
import {defaultLayout, erasedDrives, erasePhrase, erasePhraseMatches, layoutOptions, pickLayout, poolNameProblem, setupCandidates, setupSteps, suggestedName, type FsKind, type Layout} from '../storage/setupPlan'

type Health = {passed: boolean | null; temperature: number | null; powerOnHours: number | null; lifetimeUsed: number | null; reallocated: number | null; pending: number | null}
export type Drive = {
	path: string
	id: string
	name: string
	model: string | null
	serial: string | null
	size: number
	kind: 'hdd' | 'ssd' | 'nvme' | 'pmem'
	transport: string | null
	removable: boolean
	role: 'system' | 'pool' | 'blank' | 'data'
	pool: string | null
	mounted: boolean
	mounts: string[]
	btrfs: {uuid: string; label: string | null; mounted: boolean} | null
	zfs: {pool: string | null} | null
	sleepMinutes: number | null
	health: Health | null
}
type Pool = {
	kind: 'btrfs' | 'zfs'
	health?: string
	name: string
	uuid: string
	mountpoint: string
	folder: string
	mounted: boolean
	devices: string[]
	size: number | null
	free: number | null
	profile: string | null
	errors: number
	scrub: {state: string; errors: string; started: string | null; summary?: string} | null
}
type Importable = {kind: 'btrfs' | 'zfs'; uuid: string; label: string | null; devices: string[]; state?: string; otherSystem?: boolean; note?: string}

const tb = (n?: number | null) => (n == null ? '–' : bytes(n, n >= 1e12 ? 1 : 0))
const KIND: Record<Drive['kind'], string> = {hdd: 'Hard drive', ssd: 'SSD', nvme: 'NVMe SSD', pmem: 'Optane PMem'}

export function driveIssues(d: Drive): string[] {
	const h = d.health
	if (!h) return []
	return [
		h.passed === false && 'Health check failed',
		(h.reallocated ?? 0) > 0 && `${h.reallocated} reallocated sector${h.reallocated === 1 ? '' : 's'}`,
		(h.pending ?? 0) > 0 && `${h.pending} unreadable sector${h.pending === 1 ? '' : 's'}`,
		(h.lifetimeUsed ?? 0) >= 80 && `${h.lifetimeUsed}% of rated life used`,
		(h.temperature ?? 0) >= (d.kind === 'hdd' ? 55 : d.kind === 'pmem' ? 85 : 70) && 'Running hot',
	].filter(Boolean) as string[]
}

function Section({title, children, footer, right}: {title: string; children: ReactNode; footer?: ReactNode; right?: ReactNode}) {
	return (
		<section>
			<div className="section-head">
				<h2>{title}</h2>
				{right}
			</div>
			<div className="glass group" style={{'--inset': '66px'} as CSSProperties}>
				{children}
			</div>
			{footer && <p className="footer-note storage-note">{footer}</p>}
		</section>
	)
}

function DriveRow({d, onClick, trailing, checked}: {d: Drive; onClick?: () => void; trailing?: ReactNode; checked?: boolean}) {
	const {tempUnit} = useStatView()
	const issues = driveIssues(d)
	const color = issues.length ? 'var(--peach)' : d.role === 'system' ? '#8e8e93' : d.role === 'pool' ? 'var(--teal)' : 'var(--blue)'
	const role = d.role === 'system' ? 'System drive' : d.role === 'pool' ? `In pool “${d.pool}”` : d.role === 'blank' ? 'Blank, ready to use' : d.btrfs ? 'Btrfs, can be imported' : d.zfs ? `ZFS pool “${d.zfs.pool ?? '?'}”, can be imported` : 'Has data'
	const inner = (
		<>
			<span className="row-ico" style={{'--c': color, width: 40, height: 40, borderRadius: 11} as CSSProperties}>
				<Icon name={d.removable ? 'usb' : d.kind === 'hdd' ? 'disc' : 'disk'} size={21} />
			</span>
			<span className="main">
				<b style={{fontWeight: 580}}>{d.model ?? d.name}</b>
				<span>{[KIND[d.kind], tb(d.size), d.health?.temperature != null ? formatTemp(d.health.temperature, tempUnit) : null, role].filter(Boolean).join(' · ')}</span>
				{issues.length > 0 && <span className="drive-warn">{issues.join(' · ')}</span>}
			</span>
			{trailing ?? (onClick ? <Icon name="chevron" size={18} className="chev" /> : null)}
		</>
	)
	return onClick ? (
		<button className="row drive-row" onClick={onClick} role={checked === undefined ? undefined : 'checkbox'} aria-checked={checked}>
			{inner}
		</button>
	) : (
		<div className="row static drive-row">{inner}</div>
	)
}

type GrowDrive = NonNullable<DiskUsage['drive']>

function UnusedSpace({onDone, target}: {onDone: () => void; target: StorageTarget}) {
	const toast = useToast()
	const qc = useQueryClient()
	const owner = useUser().data?.role === 'owner'
	const swarm = target !== 'host'
	const growKey = swarm ? ['swarm.storage.growStatus', target.agentId] : ['system.diskUsage']
	const disk = useQuery({
		queryKey: growKey,
		queryFn: async (): Promise<GrowDrive | null> => {
			if (target === 'host') return (await query<DiskUsage>('system.diskUsage')).drive ?? null
			return query<GrowDrive | null>('swarm.storage.growStatus', {id: target.agentId})
		},
		refetchInterval: 60_000,
	})
	const d = disk.data
	const [asking, setAsking] = useState(false)
	const [password, setPassword] = useState('')
	const [busy, setBusy] = useState(false)
	const [error, setError] = useState('')
	if (!d || typeof d.notInUse !== 'number' || d.notInUse <= 0 || !Array.isArray(d.steps)) return null
	const notLast = d.steps.includes('partition-not-last')
	const grow = async () => {
		setBusy(true)
		setError('')
		try {
			if (target === 'host') await mutate('storage.growSystem', password ? {password} : {})
			else await mutate('swarm.storage.growSystem', password ? {id: target.agentId, password} : {id: target.agentId})
			setAsking(false)
			setPassword('')
			toast(`Done: the system now uses all ${bytes(d.size, 0)}`)
			qc.invalidateQueries({queryKey: growKey})
			onDone()
		} catch (e) {
			const msg = (e as Error).message
			if (/NEEDS_PASSWORD/.test(msg)) setAsking(true)
			else setError(msg)
		} finally {
			setBusy(false)
		}
	}
	return (
		<div className="unused-space" style={{margin: '0 0 18px'}}>
			<b>{bytes(d.notInUse, 0)} of your {bytes(d.size, 0)} drive isn’t in use yet</b>
			<span>
				{notLast
					? 'The drive got bigger, but the system’s partition isn’t the last one on it, so it can’t simply be grown. Use a partition tool (like GParted) from a live USB.'
					: `The drive got bigger, but the system still has its old size. My Own Data Center can grow the partition${d.encrypted ? ', its encryption' : ''} and the filesystem into the new space while it runs. Only ever grows; nothing is erased.`}
			</span>
			{asking && (
				<input
					type="password"
					className="unused-pw"
					autoFocus
					aria-label="Disk password"
					placeholder="Disk password (the one you type at startup)"
					value={password}
					onChange={(e) => setPassword(e.target.value)}
					onKeyDown={(e) => e.key === 'Enter' && password && !busy && grow()}
				/>
			)}
			{error && <span className="unused-err">{error}</span>}
			{!notLast && owner && (
				<button type="button" className="btn primary small" disabled={busy || (asking && !password)} onClick={grow}>
					{busy ? 'Growing…' : asking ? 'Unlock and grow' : 'Use the extra space'}
				</button>
			)}
		</div>
	)
}

export type StorageTarget = 'host' | {agentId: string; name: string}

export function StoragePage({onBack, target = 'host'}: {onBack?: () => void; target?: StorageTarget}) {
	const qc = useQueryClient()
	const toast = useToast()
	const confirm = useConfirm()
	const [drive, setDrive] = useState<Drive | null>(null)
	const [queryText, setQueryText] = useState('')
	const [filter, setFilter] = useState<StorageFilter>('all')
	const [refreshing, setRefreshing] = useState(false)
	const [creating, setCreating] = useState(false)
	const [settingUp, setSettingUp] = useState(false)
	const [adding, setAdding] = useState<Pool | null>(null)
	const [importing, setImporting] = useState<Importable | null>(null)
	const [busy, setBusy] = useState(false)
	const swarm = target !== 'host'
	const rpc = (name: string) => (target === 'host' ? `storage.${name}` : `swarm.storage.${name}`)
	const args = (extra: object = {}) => (target === 'host' ? extra : {id: target.agentId, ...extra})

	const status = useQuery({queryKey: [rpc('status'), args()], queryFn: () => query<{helperAvailable: boolean; zfsAvailable?: boolean}>(rpc('status'), args())})
	const disksQ = useQuery({queryKey: [rpc('disks'), args()], queryFn: () => query<Drive[]>(rpc('disks'), args()), refetchInterval: 30_000})
	const poolsQ = useQuery({queryKey: [rpc('pools'), args()], queryFn: () => query<Pool[]>(rpc('pools'), args()), refetchInterval: 10_000})
	const importQ = useQuery({queryKey: [rpc('importable'), args()], queryFn: () => query<Importable[]>(rpc('importable'), args())})
	const drives = disksQ.data ?? []
	const pools = poolsQ.data ?? []
	const imports = importQ.data ?? []
	const blank = drives.filter((d) => d.role === 'blank')
	const candidates = setupCandidates(drives)
	const driveFacts: (StorageFact & {drive: Drive})[] = drives.map((d) => ({
		kind: 'drive',
		name: [d.model, d.name, d.serial, d.pool].filter(Boolean).join(' '),
		mounted: d.mounted,
		unhealthy: driveIssues(d).length > 0,
		drive: d,
	}))
	const poolFacts: (StorageFact & {pool: Pool})[] = pools.map((p) => ({
		kind: 'pool',
		name: p.name,
		mounted: p.mounted,
		unhealthy: poolUnhealthy(p),
		pool: p,
	}))
	const importFacts: (StorageFact & {item: Importable})[] = imports.map((item) => ({
		kind: 'import',
		name: item.label ?? 'Unnamed filesystem',
		mounted: false,
		unhealthy: !!item.otherSystem,
		item,
	}))
	const shownDrives = visibleStorage(driveFacts, filter, queryText)
	const shownPools = visibleStorage(poolFacts, filter, queryText)
	const shownImports = visibleStorage(importFacts, filter, queryText)
	const listed = drives.length + pools.length + imports.length
	const shown = shownDrives.length + shownPools.length + shownImports.length
	const ready = status.data?.helperAvailable
	const browserOnline = useBrowserOnline()
	const poolsProblem = queryProblem(poolsQ, browserOnline)
	const drivesView = storageDrivesView({isLoading: disksQ.isLoading, error: disksQ.error, data: disksQ.data})
	const statusMessage = storageStatusMessage(status)

	const refresh = () => {
		setRefreshing(true)
		const growKey = swarm ? 'swarm.storage.growStatus' : 'system.diskUsage'
		void Promise.all([rpc('disks'), rpc('pools'), rpc('importable'), growKey].map((k) => qc.invalidateQueries({queryKey: [k]}))).finally(() => setRefreshing(false))
	}
	const act = async (name: string, extra: object, done: string) => {
		setBusy(true)
		try {
			await mutate(rpc(name), args(extra))
			toast(done)
			refresh()
			return true
		} catch (e) {
			toast((e as Error).message, true)
			return false
		} finally {
			setBusy(false)
		}
	}
	const scrub = async (p: Pool) => {
		if (await confirm({title: `Check “${p.name}” for errors?`, body: 'Every block is read and, where there’s a good copy, repaired. It runs in the background and can take hours on big drives. You can keep using the pool.', confirm: 'Start check', icon: 'shield'}))
			act('scrub', {name: p.name, kind: p.kind}, 'Error check started')
	}
	const importZfs = async (i: Importable) => {
		const ok = await confirm(
			i.otherSystem
				? {title: `Import “${i.label}” anyway?`, body: `This ZFS pool was last used by another system. Only continue if that system is off or no longer using these drives: two systems using one pool at once can destroy it.${i.note && !/another system/i.test(i.note) ? ` ${i.note}` : ''}`, confirm: 'Import anyway', danger: true}
				: {title: `Import “${i.label}”?`, body: swarm ? 'The ZFS pool is imported as it is, with nothing on it changed, and is mounted at ~/Pools on this computer.' : 'The ZFS pool is imported as it is, with nothing on it changed, and shows up in Files under Home → Pools.', confirm: 'Import', icon: 'download'},
		)
		if (ok) act('importPool', {uuid: i.uuid, force: !!i.otherSystem}, `${i.label} imported`)
	}
	const forget = async (p: Pool) => {
		if (await confirm({title: swarm ? `Remove “${p.name}” from this computer?` : `Remove “${p.name}” from this server?`, body: `The pool is ${p.kind === 'zfs' ? 'exported' : 'unmounted'} and no longer mounted at startup. Nothing on its drives is erased, and you can import it again later. Stop apps and shares that use it first.`, confirm: 'Remove', danger: true}))
			act('forgetPool', {name: p.name, kind: p.kind}, `${p.name} removed`)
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
					{swarm ? `Storage · ${target.name}` : 'Storage'}
				</h1>
				<button type="button" className="btn small stores-btn" aria-label="Refresh" title="Refresh" disabled={refreshing} onClick={() => (haptic(5), refresh())}>
					{refreshing ? <span className="spinner" /> : <Icon name="restart" size={17} />}
				</button>
			</div>
			<FilterBar
				query={queryText}
				onQuery={setQueryText}
				queryLabel="Find a drive or pool"
				placeholder="Name"
				slotsLabel="Which drives and pools"
				slots={storageSlots(filter)}
				onSlot={(slot) => setFilter((current) => nextStorageFilter(current, slot))}
			/>
			{listed > 0 && shown !== listed && shown > 0 && <p className="subtitle">{shown} of {listed} shown</p>}

			{statusMessage && (
				<div className="error" role="alert" style={{marginBottom: 14}}>
					<Icon name="alert" size={18} />
					{statusMessage}
				</div>
			)}

			<UnusedSpace onDone={refresh} target={target} />

			{ready === false && (
				<Card style={{marginBottom: 18}}>
					<b>Storage tools aren’t set up</b>
					<p className="muted" style={{margin: '6px 0 0', fontSize: 14}}>
						{swarm
							? 'Run the connector install again on this computer (in Machines, tap + and choose Add a computer).'
							: 'Run the installer again on the server. It adds the small helper that manages drives, pools and network shares, then come back here.'}
					</p>
				</Card>
			)}

			{filter !== 'drives' && (
				<Section
					title="Pools"
					right={
						<span className="storage-head-actions">
							<button className="link-btn" onClick={() => (haptic(6), setSettingUp(true))} disabled={!ready || !candidates.length}>
								Set up drives
							</button>
							<button className="link-btn" onClick={() => setCreating(true)} disabled={!ready || !blank.length}>
								New pool
							</button>
						</span>
					}
					footer={
						pools.length
							? swarm
								? 'Pools are mounted at ~/Pools on this computer.'
								: 'Pools are in Files under Home → Pools. Share any folder in them from Files.'
							: drivesView.error
								? undefined
								: blank.length
								? swarm
									? 'A pool turns one or more blank drives into space for your files, mirrored if you like. It is mounted at ~/Pools on this computer.'
									: 'A pool turns one or more blank drives into space for your files, mirrored if you like. It shows up in Files under Home → Pools.'
								: candidates.length
									? 'Set up drives turns the drives below into a pool: it wipes them, protects them the way you pick, and makes the pool, in one go.'
									: 'Connect a blank drive to make a pool. Drives that already hold data are listed below with how to free them.'
					}
				>
					{poolsQ.isLoading ? (
						<div className="row static muted">Loading…</div>
					) : poolsProblem && !poolsQ.data ? (
						<div className="error" role="alert">
							<Icon name="alert" size={18} />
							{poolsProblem}
						</div>
					) : pools.length === 0 ? (
						<div className="row static muted">No pools yet</div>
					) : shownPools.length === 0 ? (
						<div className="row static muted">Nothing matches</div>
					) : (
						shownPools.map(({pool: p}) => {
							const used = p.size && p.free != null ? (p.size - p.free) / p.size : 0
							const warn = !p.mounted || p.errors > 0 || (p.scrub?.errors ?? '') !== '' || (p.health !== undefined && p.health !== 'ONLINE')
							return (
								<div key={p.uuid} className="row static pool-row" style={{display: 'block', paddingBlock: 14}}>
									<div style={{display: 'flex', alignItems: 'center', gap: 12}}>
										<span className="row-ico" style={{'--c': warn ? 'var(--peach)' : 'var(--teal)', width: 40, height: 40, borderRadius: 11} as CSSProperties}>
											<Icon name="shield" size={21} />
										</span>
										<span className="main" style={{flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column'}}>
											<b style={{fontWeight: 600}}>{p.name}</b>
											<span className="muted" style={{fontSize: 13}}>
												{p.mounted
													? `${p.kind === 'zfs' ? 'ZFS' : 'Btrfs'} · ${poolLayoutWords(p.profile)} · ${p.devices.length} drive${p.devices.length === 1 ? '' : 's'}${p.health && p.health !== 'ONLINE' ? ` · ${p.health.toLowerCase()}` : ''}`
													: POOL_NOT_MOUNTED}
											</span>
										</span>
									</div>
									{p.mounted && (
										<>
											<span className="progress" style={{height: 7, marginTop: 12, display: 'block'}}>
												<i style={{width: `${Math.min(100, used * 100)}%`, background: used > 0.9 ? 'var(--red)' : used > 0.75 ? 'var(--yellow)' : 'var(--accent-text)'}} />
											</span>
											<div className="hero-nums" style={{marginTop: 6}}>
												<span>
													<b>{tb(p.size && p.free != null ? p.size - p.free : null)}</b> used
												</span>
												<span>
													<b>{tb(p.free)}</b> free
												</span>
											</div>
											<p className="muted" style={{fontSize: 12.5, margin: '8px 0 0'}}>{poolCheckText(p)}</p>
										</>
									)}
									<div style={{display: 'flex', gap: 8, marginTop: 12, flexWrap: 'wrap'}}>
										{p.mounted && (
											<button className="btn small" disabled={busy || p.scrub?.state === 'running'} onClick={() => scrub(p)}>
												<Icon name="shield" size={16} /> Check for errors
											</button>
										)}
										{p.mounted && p.kind === 'btrfs' && (
											<button className="btn small" disabled={busy || !blank.length} onClick={() => setAdding(p)}>
												<Icon name="plus" size={16} /> Add a drive
											</button>
										)}
										<button className="btn small" disabled={busy} onClick={() => forget(p)}>
											Remove
										</button>
									</div>
								</div>
							)
						})
					)}
				</Section>
			)}

			{shownImports.length > 0 && (
				<Section title="Existing pools found" footer="These drives already hold a pool. Importing it changes nothing on the drives.">
					{shownImports.map(({item: i}) => (
						<div key={i.uuid} className="row static">
							<span className="row-ico" style={{'--c': 'var(--blue)', width: 40, height: 40, borderRadius: 11} as CSSProperties}>
								<Icon name="download" size={20} />
							</span>
							<span className="main">
								<b style={{fontWeight: 580}}>{i.label ?? 'Unnamed filesystem'}</b>
								<span>{i.kind === 'zfs' ? `ZFS · ${(i.state ?? '').toLowerCase()}${i.otherSystem ? ' · last used by another system' : ''}` : `Btrfs · ${i.devices.join(', ')}`}</span>
							</span>
							<button className="btn small" disabled={!ready || busy} onClick={() => (i.kind === 'zfs' ? importZfs(i) : setImporting(i))}>
								Import
							</button>
						</div>
					))}
				</Section>
			)}

			{filter !== 'pools' && (
				<Section title="Drives" footer={drivesView.error ? undefined : drives.some((d) => d.role === 'data' && !d.btrfs) ? 'A drive that has data can’t be used for a pool until you format it (choose blank).' : undefined}>
					{drivesView.loading ? (
						<div className="row static muted">Loading…</div>
					) : drivesView.error ? (
						<div className="error" role="alert">
							<Icon name="alert" size={18} />
							{drivesView.error}
						</div>
					) : shownDrives.length === 0 && drives.length > 0 ? (
						<div className="row static muted">Nothing matches</div>
					) : (
						shownDrives.map(({drive: d}) => <DriveRow key={d.path} d={d} onClick={() => setDrive(d)} />)
					)}
				</Section>
			)}

			<DriveSheet d={drive} onClose={() => setDrive(null)} onChanged={refresh} rpc={rpc} args={args} />
			{ready && !status.data?.zfsAvailable && !swarm && (
				<p className="footer-note storage-note" style={{marginTop: -8}}>
					ZFS isn’t installed. To add it, run <code>{ZFS_INSTALL_COMMAND}</code> on the server.
				</p>
			)}
			{settingUp && <SetupDrives drives={candidates} zfs={!!status.data?.zfsAvailable} taken={pools.map((p) => p.name)} swarm={swarm} onClose={() => setSettingUp(false)} onDone={refresh} rpc={rpc} args={args} />}
			{creating && <NewPool drives={blank} zfs={!!status.data?.zfsAvailable} taken={pools.map((p) => p.name)} swarm={swarm} onClose={() => setCreating(false)} onDone={refresh} rpc={rpc} args={args} />}
			{adding && <AddDrive pool={adding} drives={blank} onClose={() => setAdding(null)} onDone={refresh} rpc={rpc} args={args} />}
			{importing && <ImportPool fs={importing} taken={pools.map((p) => p.name)} swarm={swarm} onClose={() => setImporting(null)} onDone={refresh} rpc={rpc} args={args} />}
		</div>
	)
}

const SLEEP = [
	{id: '0', label: 'Never'},
	{id: '20', label: '20 min'},
	{id: '60', label: '1 hr'},
	{id: '240', label: '4 hr'},
] as const

type StorageCall = {rpc: (name: string) => string; args: (extra?: object) => object}

function DriveSheet({d, onClose, onChanged, rpc, args}: {d: Drive | null; onClose: () => void; onChanged: () => void} & StorageCall) {
	const {tempUnit} = useStatView()
	const toast = useToast()
	const [sleep, setSleep] = useState<string | null>(null)
	const [formatting, setFormatting] = useState(false)
	const [busy, setBusy] = useState(false)
	const h = d?.health
	const issues = d ? driveIssues(d) : []
	const current = sleep ?? String(d?.sleepMinutes ?? 0)
	const device = d ? d.id || d.path : ''
	const close = () => {
		setSleep(null)
		setFormatting(false)
		setBusy(false)
		onClose()
	}
	const setSleepTo = async (v: string) => {
		if (!d) return
		setSleep(v)
		try {
			await mutate(rpc('setSleep'), args({device: d.path, minutes: Number(v)}))
			toast(v === '0' ? 'This drive won’t sleep' : 'Sleep time saved')
			onChanged()
		} catch (e) {
			setSleep(null)
			toast((e as Error).message, true)
		}
	}
	const unmount = async () => {
		if (!d) return
		setBusy(true)
		try {
			await mutate(rpc('unmount'), args({device}))
			toast('Drive unmounted')
			onChanged()
			close()
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setBusy(false)
		}
	}
	const mount = async () => {
		if (!d) return
		setBusy(true)
		try {
			await mutate(rpc('mount'), args({device}))
			toast('Drive mounted')
			onChanged()
			close()
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setBusy(false)
		}
	}
	const format = async (filesystem: FormatKind) => {
		if (!d) return
		setBusy(true)
		try {
			await mutate(rpc('format'), args({device, filesystem}))
			toast(filesystem === 'blank' ? 'Drive wiped' : `Drive formatted as ${filesystem === 'exfat' ? 'exFAT' : filesystem}`)
			onChanged()
			close()
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setBusy(false)
		}
	}
	return (
		<Sheet open={!!d} onClose={close} label="Drive">
			{d && (
				<>
					<SheetHeader title={d.model ?? d.name} subtitle={`${KIND[d.kind]} · ${tb(d.size)} · ${d.path}`} onClose={close} />
					{issues.length > 0 && (
						<div className="error" role="alert" style={{marginBottom: 14}}>
							<Icon name="alert" size={18} />
							{issues.join(' · ')}. Back up what’s on it.
						</div>
					)}
					<KV
						rows={[
							['Health', h ? (h.passed === false ? 'Failed' : issues.length ? 'Needs attention' : h.passed ? 'Good' : 'Unknown') : 'Not available'],
							...(h?.temperature != null ? ([['Temperature', formatTemp(h.temperature, tempUnit)]] as [string, ReactNode][]) : []),
							...(h?.powerOnHours != null ? ([['Powered on', poweredOnText(h.powerOnHours)]] as [string, ReactNode][]) : []),
							...(h?.lifetimeUsed != null ? ([['Life used', `${h.lifetimeUsed}%`]] as [string, ReactNode][]) : []),
							['Serial', d.serial ?? '–'],
							['Used for', d.role === 'system' ? 'Omarchy (system)' : d.role === 'pool' ? `Pool “${d.pool}”` : d.role === 'blank' ? 'Nothing yet' : d.btrfs ? 'A Btrfs filesystem' : 'Existing data'],
						]}
					/>
					{d.kind === 'hdd' && d.role !== 'system' && (
						<div style={{marginTop: 18}}>
							<b style={{fontSize: 14}}>Sleep when idle</b>
							<p className="muted" style={{fontSize: 13, margin: '4px 0 10px'}}>
								Spins the drive down after this long without use. Saves power and noise; the first file you open afterwards takes a few seconds.
							</p>
							<Segmented label="Sleep when idle" value={(SLEEP.some((s) => s.id === current) ? current : '0') as (typeof SLEEP)[number]['id']} options={[...SLEEP]} onChange={setSleepTo} />
						</div>
					)}
					<div style={{marginTop: 18}}>
						{d.role === 'system' && (
							<p className="muted" style={{fontSize: 13, margin: 0}}>
								This is the system disk.
							</p>
						)}
						{d.role === 'pool' && (
							<p className="muted" style={{fontSize: 13, margin: 0}}>
								In pool “{d.pool}”.
							</p>
						)}
						{d.mounted && d.role !== 'system' && d.role !== 'pool' && (
							<p className="muted" style={{fontSize: 13, margin: '0 0 10px'}}>
								Unmount this drive before formatting.
							</p>
						)}
						{canUnmount(d) && (
							<button className="btn block" disabled={busy} onClick={() => (haptic(6), unmount())}>
								{busy ? <span className="spinner" /> : null}
								Unmount
							</button>
						)}
						{canMount(d) && (
							<button className="btn block" disabled={busy} onClick={() => (haptic(6), mount())}>
								{busy ? <span className="spinner" /> : null}
								Mount
							</button>
						)}
						{canFormat(d) && (
							<button className="btn block danger" disabled={busy} onClick={() => (haptic(6), setFormatting(true))}>
								Format
							</button>
						)}
					</div>
					{formatting && <FormatDialog d={d} busy={busy} onClose={() => setFormatting(false)} onConfirm={format} />}
				</>
			)}
		</Sheet>
	)
}

const FORMAT_FS: {id: FormatKind; label: string}[] = [
	{id: 'blank', label: 'Blank'},
	{id: 'ext4', label: 'ext4'},
	{id: 'exfat', label: 'exFAT'},
]

function FormatDialog({d, busy, onClose, onConfirm}: {d: Drive; busy: boolean; onClose: () => void; onConfirm: (fs: FormatKind) => void}) {
	const uid = useId()
	const [filesystem, setFilesystem] = useState<FormatKind>('blank')
	const [typed, setTyped] = useState('')
	const token = formatConfirmToken(d)
	const ok = formatPhraseMatches(d, typed)
	const about = filesystem === 'blank' ? 'Wipes the drive. Use this before adding it to a pool.' : filesystem === 'ext4' ? 'A Linux filesystem. Fine for files on this computer.' : 'Works with Windows and macOS too.'
	return (
		<Sheet open onClose={onClose} label="Format">
			<SheetHeader title="Format this drive?" subtitle={`${d.model ?? d.name} · ${tb(d.size)}`} onClose={onClose} />
			<p className="muted" style={{fontSize: 14, marginTop: 0}}>
				This erases everything on the drive. There is no undo.
			</p>
			<Segmented label="Filesystem" value={filesystem} options={FORMAT_FS} onChange={setFilesystem} />
			<p className="muted" style={{fontSize: 13, margin: '10px 0 0'}}>
				{about}
			</p>
			<div className="field" style={{marginTop: 16}}>
				<label htmlFor={`${uid}format-confirm`}>Type “{token}” to confirm</label>
				<input
					id={`${uid}format-confirm`}
					value={typed}
					autoCapitalize="off"
					autoCorrect="off"
					spellCheck={false}
					placeholder={token}
					onChange={(e) => setTyped(e.target.value)}
				/>
			</div>
			<button className="btn block danger solid" style={{marginTop: 16}} disabled={busy || !ok} onClick={() => onConfirm(filesystem)}>
				{busy ? <span className="spinner" /> : null}
				{busy ? 'Formatting…' : 'Format'}
			</button>
		</Sheet>
	)
}

function NewPool({drives, zfs, taken, swarm, onClose, onDone, rpc, args}: {drives: Drive[]; zfs: boolean; taken: string[]; swarm: boolean; onClose: () => void; onDone: () => void} & StorageCall) {
	const toast = useToast()
	const confirm = useConfirm()
	const [name, setName] = useState(taken.includes('storage') ? '' : 'storage')
	const [picked, setPicked] = useState<string[]>(drives.length === 1 ? [drives[0].path] : [])
	const [fsKind, setFsKind] = useState<FsKind>('btrfs')
	const [profile, setProfile] = useState<Layout>('raid1')
	const [busy, setBusy] = useState(false)
	const sel = drives.filter((d) => picked.includes(d.path))
	const sizes = sel.map((d) => d.size)
	const options = layoutOptions(fsKind, sizes)
	const chosen = pickLayout(fsKind, sizes, profile)
	const effective = chosen?.id ?? defaultLayout(fsKind, sel.length)
	const usable = chosen ? chosen.usable : 0
	const nameOk = /^[a-z][a-z0-9-]{0,31}$/.test(name) && !taken.includes(name)
	const create = async () => {
		const list = sel.map((d) => `${d.model ?? d.name} (${tb(d.size)})`).join(', ')
		if (!(await confirm({title: `Create pool “${name}”?`, body: `${list} will be formatted for the pool. They’re blank now, so nothing is lost.`, confirm: 'Create pool', icon: 'shield'}))) return
		setBusy(true)
		try {
			await mutate(rpc('createPool'), args({name, fs: fsKind, profile: effective, devices: sel.map((d) => d.path)}))
			toast(poolCreatedToast(name, swarm))
			onDone()
			onClose()
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setBusy(false)
		}
	}
	return (
		<Sheet open onClose={onClose} label="New pool">
			<SheetHeader title="New pool" subtitle="Blank drives become one place for your files" onClose={onClose} />
			<Field
				label="Name"
				value={name}
				autoCapitalize="none"
				autoCorrect="off"
				onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32))}
				placeholder="storage"
				error={name && !nameOk ? (taken.includes(name) ? 'That name is taken.' : 'Start with a letter; use a-z, 0-9 and -.') : undefined}
			/>
			<div className="section-head" style={{marginTop: 16}}>
				<h2>Drives</h2>
			</div>
			<div className="glass group" style={{'--inset': '66px'} as CSSProperties}>
				{drives.map((d) => (
					<DriveRow
						key={d.path}
						d={d}
						onClick={() => setPicked((p) => (p.includes(d.path) ? p.filter((x) => x !== d.path) : [...p, d.path]))}
						checked={picked.includes(d.path)}
						trailing={<Icon name={picked.includes(d.path) ? 'checked' : 'unchecked'} size={22} />}
					/>
				))}
			</div>
			{zfs && (
				<div style={{marginTop: 16}}>
					<Segmented
						label="Filesystem"
						value={fsKind}
						options={[
							{id: 'btrfs', label: 'Btrfs'},
							{id: 'zfs', label: 'ZFS'},
						]}
						onChange={(v) => (setFsKind(v), setProfile(v === 'zfs' ? 'mirror' : 'raid1'))}
					/>
				</div>
			)}
			{sel.length > 0 && chosen && (
				<>
					<div style={{marginTop: 12}}>
						<Segmented label="Layout" value={effective} options={options.map(({id, label}) => ({id, label}))} onChange={setProfile} />
					</div>
					<p className="muted" style={{fontSize: 13, marginTop: 10}}>
						{chosen.about} About <b>{tb(usable)}</b> usable.
						{fsKind === 'zfs' ? ' ZFS pools can’t easily grow one drive at a time, so start with the drives you plan to use.' : ''}
					</p>
				</>
			)}
			<button className="btn primary block" style={{marginTop: 16}} disabled={busy || !nameOk || !sel.length} onClick={create}>
				{busy ? <span className="spinner" /> : null}
				{busy ? 'Creating…' : 'Create pool'}
			</button>
		</Sheet>
	)
}

function AddDrive({pool, drives, onClose, onDone, rpc, args}: {pool: Pool; drives: Drive[]; onClose: () => void; onDone: () => void} & StorageCall) {
	const toast = useToast()
	const confirm = useConfirm()
	const [busy, setBusy] = useState(false)
	const add = async (d: Drive) => {
		if (!(await confirm({title: `Add ${d.model ?? d.name} to “${pool.name}”?`, body: `It’s formatted into the pool, then your files are rebalanced across all drives in the background. That can take hours; the pool stays usable.`, confirm: 'Add drive', icon: 'plus'}))) return
		setBusy(true)
		try {
			await mutate(rpc('addToPool'), args({name: pool.name, device: d.path}))
			toast(`${d.model ?? d.name} added. Rebalancing in the background.`)
			onDone()
			onClose()
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setBusy(false)
		}
	}
	return (
		<Sheet open onClose={onClose} label="Add a drive">
			<SheetHeader title={`Add a drive to ${pool.name}`} subtitle="Blank drives only" onClose={onClose} />
			<div className="glass group" style={{'--inset': '66px'} as CSSProperties}>
				{drives.map((d) => (
					<DriveRow key={d.path} d={d} onClick={busy ? undefined : () => add(d)} />
				))}
			</div>
		</Sheet>
	)
}

function ImportPool({fs, taken, swarm, onClose, onDone, rpc, args}: {fs: Importable; taken: string[]; swarm: boolean; onClose: () => void; onDone: () => void} & StorageCall) {
	const toast = useToast()
	const suggestion = (fs.label ?? 'imported').toLowerCase().replace(/^omarchy-/, '').replace(/[^a-z0-9-]/g, '-').replace(/^[^a-z]+/, '').slice(0, 32) || 'imported'
	const [name, setName] = useState(taken.includes(suggestion) ? '' : suggestion)
	const [busy, setBusy] = useState(false)
	const ok = /^[a-z][a-z0-9-]{0,31}$/.test(name) && !taken.includes(name)
	const go = async () => {
		setBusy(true)
		try {
			await mutate(rpc('importPool'), args({name, uuid: fs.uuid}))
			toast(poolImportedToast(name, swarm))
			onDone()
			onClose()
		} catch (e) {
			toast((e as Error).message, true)
		} finally {
			setBusy(false)
		}
	}
	return (
		<Sheet open onClose={onClose} label="Import pool">
			<SheetHeader title="Import pool" subtitle={fs.devices.join(', ')} onClose={onClose} />
			<p className="muted" style={{fontSize: 14, marginTop: 0}}>
				Mounts this existing Btrfs filesystem as a pool and at every startup. Nothing on it changes.
			</p>
			<Field
				label="Name"
				value={name}
				autoCapitalize="none"
				onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32))}
				error={name && !ok ? (taken.includes(name) ? 'That name is taken.' : 'Start with a letter; use a-z, 0-9 and -.') : undefined}
			/>
			<button className="btn primary block" style={{marginTop: 16}} disabled={busy || !ok} onClick={go}>
				{busy ? 'Importing…' : 'Import'}
			</button>
		</Sheet>
	)
}

type SetupStage = 'drives' | 'layout' | 'confirm' | 'working' | 'done' | 'failed'
type SetupLine = {path: string; label: string; state: 'waiting' | 'running' | 'ok' | 'failed'}

// One flow from drives to a pool: pick drives, pick how they're kept, confirm what's erased, then it
// unmounts, wipes and makes the pool. Each step is one the Storage page already offers on its own.
function SetupDrives({drives, zfs, taken, swarm, onClose, onDone, rpc, args}: {drives: Drive[]; zfs: boolean; taken: string[]; swarm: boolean; onClose: () => void; onDone: () => void} & StorageCall) {
	const uid = useId()
	const [stage, setStage] = useState<SetupStage>('drives')
	const [picked, setPicked] = useState<string[]>(drives.length === 1 ? [drives[0].path] : [])
	const [fsKind, setFsKind] = useState<FsKind>('btrfs')
	const [profile, setProfile] = useState<Layout>('raid1')
	const [name, setName] = useState(suggestedName(taken))
	const [typed, setTyped] = useState('')
	const [lines, setLines] = useState<SetupLine[]>([])
	const [failure, setFailure] = useState('')
	const sel = drives.filter((d) => picked.includes(d.path))
	const sizes = sel.map((d) => d.size)
	const options = layoutOptions(fsKind, sizes)
	const chosen = pickLayout(fsKind, sizes, profile)
	const layout = chosen?.id ?? defaultLayout(fsKind, sel.length)
	const erased = erasedDrives(sel)
	const phrase = erasePhrase(erased.length)
	const nameProblem = poolNameProblem(name, taken)
	const working = stage === 'working'
	const close = () => {
		if (working) return
		if (stage === 'done' || stage === 'failed') onDone()
		onClose()
	}
	const label = (d: Drive) => `${d.model ?? d.name} (${tb(d.size)})`
	const run = async () => {
		haptic(12)
		const steps = setupSteps(sel)
		const plan: SetupLine[] = [
			...steps.flatMap((st) => {
				const d = sel.find((x) => x.path === st.path)!
				return [...(st.unmount ? [{path: `unmount:${st.path}`, label: `Close ${label(d)}`, state: 'waiting' as const}] : []), ...(st.wipe ? [{path: `wipe:${st.path}`, label: `Wipe ${label(d)}`, state: 'waiting' as const}] : [])]
			}),
			{path: 'pool', label: `Make the pool “${name}”`, state: 'waiting'},
		]
		setLines(plan)
		setStage('working')
		const mark = (key: string, state: SetupLine['state']) => setLines((all) => all.map((l) => (l.path === key ? {...l, state} : l)))
		const step = async (key: string, call: () => Promise<unknown>) => {
			mark(key, 'running')
			try {
				await call()
				mark(key, 'ok')
			} catch (e) {
				mark(key, 'failed')
				throw e
			}
		}
		try {
			for (const st of steps) {
				if (st.unmount) await step(`unmount:${st.path}`, () => mutate(rpc('unmount'), args({device: st.path})))
				if (st.wipe) await step(`wipe:${st.path}`, () => mutate(rpc('format'), args({device: st.path, filesystem: 'blank'})))
			}
			await step('pool', () => mutate(rpc('createPool'), args({name, fs: fsKind, profile: layout, devices: sel.map((d) => d.path)})))
			setStage('done')
		} catch (e) {
			setFailure((e as Error).message)
			setStage('failed')
		}
	}
	const title = stage === 'done' ? `“${name}” is ready` : stage === 'failed' ? 'Setup stopped' : 'Set up drives'
	const subtitle = stage === 'drives' ? 'Step 1 of 3 · Choose the drives' : stage === 'layout' ? 'Step 2 of 3 · How to keep them' : stage === 'confirm' ? 'Step 3 of 3 · Check and start' : working ? 'Working… keep this open' : stage === 'done' ? `${tb(chosen?.usable)} to use` : 'Nothing after the failed step was changed'
	return (
		<Sheet open onClose={close} label="Set up drives">
			<SheetHeader title={title} subtitle={subtitle} onClose={close} />
			{stage === 'drives' && (
				<>
					<p className="muted setup-lead">Pick the drives for one pool. The drive Omarchy runs on, and drives already in a pool, aren’t listed.</p>
					<div className="glass group" style={{'--inset': '66px'} as CSSProperties}>
						{drives.map((d) => (
							<DriveRow
								key={d.path}
								d={d}
								onClick={() => setPicked((p) => (p.includes(d.path) ? p.filter((x) => x !== d.path) : [...p, d.path]))}
								checked={picked.includes(d.path)}
								trailing={<Icon name={picked.includes(d.path) ? 'checked' : 'unchecked'} size={22} />}
							/>
						))}
					</div>
					<button className="btn primary block" style={{marginTop: 16}} disabled={!sel.length} onClick={() => (haptic(6), setProfile(defaultLayout(fsKind, sel.length)), setStage('layout'))}>
						Next
					</button>
				</>
			)}
			{stage === 'layout' && chosen && (
				<>
					{zfs && (
						<Segmented
							label="Filesystem"
							value={fsKind}
							options={[
								{id: 'btrfs', label: 'Btrfs'},
								{id: 'zfs', label: 'ZFS'},
							]}
							onChange={(v) => (setFsKind(v), setProfile(defaultLayout(v, sel.length)))}
						/>
					)}
					<div style={{marginTop: zfs ? 12 : 0}}>
						<Segmented label="Layout" value={layout} options={options.map(({id, label}) => ({id, label}))} onChange={setProfile} />
					</div>
					<p className="muted setup-lead">
						{chosen.about} About <b>{tb(chosen.usable)}</b> to use from {sel.length} drive{sel.length === 1 ? '' : 's'}.
						{fsKind === 'zfs' ? ' ZFS pools can’t easily grow one drive at a time, so start with the drives you plan to use.' : ''}
					</p>
					<Field
						label="Pool name"
						value={name}
						autoCapitalize="none"
						autoCorrect="off"
						onChange={(e) => setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32))}
						error={name && nameProblem ? nameProblem : undefined}
					/>
					<div className="setup-nav">
						<button className="btn" onClick={() => setStage('drives')}>
							Back
						</button>
						<button className="btn primary" disabled={!!nameProblem} onClick={() => (haptic(6), setTyped(''), setStage('confirm'))}>
							Next
						</button>
					</div>
				</>
			)}
			{stage === 'confirm' && chosen && (
				<>
					<KV
						rows={[
							['Pool', `${name} · ${chosen.label}${zfs ? ` (${fsKind === 'zfs' ? 'ZFS' : 'Btrfs'})` : ''}`],
							['Space to use', `About ${tb(chosen.usable)}`],
							['Where', poolPlace(name, swarm)],
						]}
					/>
					{erased.length > 0 ? (
						<div className="setup-erase" role="alert">
							<p>
								<Icon name="alert" size={18} /> <b>Everything on {erased.length === 1 ? 'this drive' : `these ${erased.length} drives`} is erased, for good:</b>
							</p>
							<ul>
								{erased.map((d) => (
									<li key={d.path}>
										{label(d)}
										{d.serial ? `, serial ${d.serial}` : ''}
										{d.mounted ? `, now open at ${d.mounts[0]}` : ''}
									</li>
								))}
							</ul>
							<div className="field">
								<label htmlFor={`${uid}erase`}>Type “{phrase}” to confirm</label>
								<input id={`${uid}erase`} value={typed} autoCapitalize="none" autoCorrect="off" autoComplete="off" spellCheck={false} onChange={(e) => setTyped(e.target.value)} />
							</div>
						</div>
					) : (
						<p className="muted setup-lead">All {sel.length === 1 ? 'of it is' : `${sel.length} drives are`} blank, so nothing is lost.</p>
					)}
					<div className="setup-nav">
						<button className="btn" onClick={() => setStage('layout')}>
							Back
						</button>
						<button className={`btn ${erased.length ? 'danger solid' : 'primary'}`} disabled={!erasePhraseMatches(erased.length, typed)} onClick={run}>
							{erased.length ? 'Erase and set up' : 'Set up'}
						</button>
					</div>
				</>
			)}
			{(working || stage === 'failed' || stage === 'done') && lines.length > 0 && stage !== 'done' && (
				<ol className="setup-steps" aria-live="polite">
					{lines.map((l) => (
						<li key={l.path} className={`setup-${l.state}`}>
							{l.state === 'running' ? <span className="spinner" /> : <Icon name={l.state === 'ok' ? 'checked' : l.state === 'failed' ? 'alert' : 'unchecked'} size={18} />}
							{l.label}
						</li>
					))}
				</ol>
			)}
			{stage === 'failed' && (
				<>
					<div className="error" role="alert">
						<Icon name="alert" size={18} />
						{failure}
					</div>
					<p className="muted setup-lead">Steps with a check mark already happened; a wiped drive stays blank. Fix what the message says, then run Set up drives again: blank drives need no typing.</p>
					<button className="btn block" onClick={close}>
						Close
					</button>
				</>
			)}
			{stage === 'done' && (
				<>
					<ul className="setup-next">
						<li>{poolFilesLine(name, swarm)}</li>
						{!swarm && <li>When you make a virtual machine or add a disk, choose “{name}” as its Drive.</li>}
						{!swarm && <li>To reach it from other computers, share a folder in it from Files.</li>}
					</ul>
					<button className="btn primary block" onClick={close}>
						Done
					</button>
				</>
			)}
		</Sheet>
	)
}
