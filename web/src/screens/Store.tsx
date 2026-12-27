import {useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode} from 'react'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'
import {PluginBrowser} from './Plugins'

import {mutate, query, type Registry, type RegistryApp, type UserApp} from '../api'
import {queryProblem, useBrowserOnline} from '../connection'
import {plural} from '../plural'
import {appUrl, useAction, useApps, useBootstrap, useCpu, useDisk, useInstallReview, useMachines, useMemory, useRegistry, useUser} from '../data'
import {isOwner} from '../isOwner'
import {FilterBar} from '../FilterBar'
import {configuredGuestCapacity, mergeCapacity, serverCapacity, storageFit, storageFitText, swarmCapacity} from '../fleet/installFit.ts'
import {computerInstallInput, confirmInstallTarget, filterInstallTargets, guestInstallInput, installAsksForMachine, installKindLabel, keepStartedChoice, pickerInstallTargets, readyInstallCount, showInstallPicker, installsOf, machineCountLabel, type InstallTarget, type InstallTargetFilter} from '../fleet/installTargets'
import {destinationCanContinue, installHasSettings, installListsSettled, installWizardDepth, installWizardMove, installWizardPages, installWizardSettle, settingsAfterMachine, type InstallWizardPage} from '../fleet/installWizard.ts'
import {reviewInstallInput, type ReviewInstallInput} from '../installReview.ts'
import {useMachineAction} from '../machines/api'
import {type StoreBinding} from '../fleet/openStore'
import {guestAgent, isContainerAgent} from '../swarm/guestLink'
import {useSwarm} from '../swarm/Swarm'
import {BeforeInstall} from '../beforeInstall'
import {CategoryChips} from '../CategoryChips'
import {useDesktop} from '../desktop/context'
import {openMachineTerminal} from '../desktop/openScreen'
import {explainProbe, openApp} from '../openApp'
import {Icon, hasIcon} from '../icons'
import {rovingKeyDown, TAB_SELECTOR} from '../roving'
import {SwitchRow} from '../containers/CreateContainerSheet'
import {AppIcon, Field, Sheet, SheetHeader, StatusPill, appStatus, bytes, haptic, isAppBusy, useConfirm, useToast} from '../ui'
import {SearchField} from './Apps'
import {remainingSuggestedStores, type StoreRepo} from '../storeSuggestions'
import {isClamped} from '../textClamp'
import {categoryOf, effectiveCategory, joinedFields, nextStartingToast, rankedCategories, searchNeedle, storeDisplayName, storeRiskHints, validCommunityStoreUrl} from '../storeBrowse'

type StoreApp = RegistryApp & {compatible?: boolean; repo?: string; unsupported?: string}

const CATEGORY_LABEL: Record<string, string> = {
	files: 'Files & Productivity',
	bitcoin: 'Bitcoin',
	finance: 'Finance',
	media: 'Media',
	networking: 'Networking',
	social: 'Social',
	automation: 'Home & Automation',
	ai: 'AI',
	developer: 'Developer Tools',
	crypto: 'Crypto',
	gaming: 'Gaming',
	photography: 'Photography',
}
const label = (c: string) => CATEGORY_LABEL[c] ?? c.charAt(0).toUpperCase() + c.slice(1)
const catIcon = (c: string) => (hasIcon(c) ? c : 'category')
const NEW_FOR_MS = 14 * 86_400_000
const FEATURED = ['immich', 'nextcloud', 'home-assistant', 'jellyfin', 'plex', 'bitcoin', 'ollama', 'vaultwarden', 'pi-hole', 'tailscale']

function generatedAppLanName(appId: string, serverHost = '') {
	const sanitize = (name: string) => name.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 63).replace(/-+$/, '')
	const taken = (published: string, host: string) => {
		const server = String(host ?? '')
		if (!server) return false
		return published === sanitize(server) || published === sanitize(server.split('.')[0] ?? '')
	}
	let host = sanitize(appId) || 'app'
	if (taken(host, serverHost)) host = sanitize(`${host}-app`) || 'app'
	if (taken(host, serverHost)) host = 'app'
	return host
}

function useStoreApp(app: StoreApp | null, opts?: {detail?: boolean}) {
	const missing = !!app && (opts?.detail || !app.description || !Array.isArray(app.gallery) || !app.website)
	return useQuery({
		queryKey: ['appStore.app', app?.id],
		queryFn: () => query<RegistryApp>('appStore.app', {appId: app!.id}),
		enabled: missing,
		staleTime: 10 * 60_000,
	})
}

const PLUGINS = '::omarchy-plugins'

export function Store({onOpenInstalled, onBack, onTerminal, bound = null}: {onOpenInstalled: (app: UserApp) => void; onOpenApp?: (app: UserApp) => void; onBack?: () => void; onTerminal?: (input: string) => void; bound?: StoreBinding | null}) {
	const registry = useRegistry()
	const browserOnline = useBrowserOnline()
	const problem = queryProblem(registry, browserOnline)
	const apps = useApps()
	const user = useUser()
	const owner = isOwner(user.data)
	const [q, setQ] = useState('')
	const [category, setCategory] = useState('all')
	const [selected, setSelected] = useState<{app: StoreApp; install?: boolean} | null>(null)
	const [stores, setStores] = useState(false)
	const [storeKey, setStoreKey] = useState('all')
	const qc = useQueryClient()
	const toast = useToast()
	const refresh = useMutation({
		mutationFn: () => mutate<number>('appStore.refresh'),
		onSuccess: async () => (await qc.invalidateQueries({queryKey: ['appStore.registry']}), toast('Up to date')),
		onError: (e) => toast((e as Error).message, true),
	})

	const storeList = useMemo(
		() => (registry.data ?? []).map((r) => ({key: r.url ?? r.meta.id, name: storeDisplayName(r.meta.name), count: r.apps.length})),
		[registry.data],
	)
	const oneStore = storeKey === 'all' ? null : (storeList.find((st) => st.key === storeKey) ?? null)
	const all = useMemo(() => {
		const seen = new Map<string, StoreApp>()
		for (const repo of registry.data ?? []) {
			if (storeKey !== 'all' && (repo.url ?? repo.meta.id) !== storeKey) continue
			for (const app of repo.apps) if (!seen.has(app.id)) seen.set(app.id, {...app, repo: storeDisplayName(repo.meta.name)})
		}
		return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name))
	}, [registry.data, storeKey])
	useEffect(() => {
		if (storeKey !== 'all' && registry.data && !storeList.some((st) => st.key === storeKey)) setStoreKey('all')
	}, [storeKey, storeList, registry.data])
	const categories = useMemo(() => rankedCategories(all), [all])
	const active = effectiveCategory(category, categories, [PLUGINS])
	const needle = searchNeedle(q)
	const featured = useMemo(() => {
		const withShots = all.filter((a) => a.shots || (a.gallery?.length ?? 0) > 0)
		const picked = FEATURED.map((id) => withShots.find((a) => a.id === id)).filter(Boolean) as StoreApp[]
		return (picked.length >= 3 ? picked : [...picked, ...withShots.filter((a) => !picked.includes(a))]).slice(0, 6)
	}, [all])
	const newlyAdded = useMemo(() => {
		const since = Date.now() - NEW_FOR_MS
		return all.filter((a) => (a.addedAt ?? 0) >= since).sort((a, b) => (b.addedAt ?? 0) - (a.addedAt ?? 0)).slice(0, 9)
	}, [all])
	const installed = useMemo(() => new Map((apps.data ?? []).map((a) => [a.id, a])), [apps.data])
	const installPlaces = useMemo(() => [{appIds: [...installed.keys()]}], [installed])

	const browsing = !needle && active === 'all'
	const shown = all
		.filter((a) => (active === 'all' || active === PLUGINS ? true : categoryOf(a.category) === active))
		.filter((a) => !needle || joinedFields([a.name, a.tagline, a.developer]).toLowerCase().includes(needle))

	const pick = (app: StoreApp, install = false) => {
		haptic(6)
		setSelected({app, install})
	}

	return (
		<div className="stagger">
			<div className="page-head store-head">
				{onBack && (
					<button className="round-btn" aria-label="Back" onClick={onBack}>
						<Icon name="back" size={20} />
					</button>
				)}
				<div className="store-heading">
					<h1 className="title">{bound ? `App Store for ${bound.name}` : 'App Store'}</h1>
					<p className="subtitle">{bound ? `Installs on ${bound.name}` : registry.isLoading ? 'Loading the catalog…' : problem && !registry.data ? 'Can’t reach your server' : oneStore ? `${plural(all.length, 'app')} in ${oneStore.name}` : `${plural(all.length, 'app')} from ${plural(storeList.length, 'store')}`}</p>
				</div>
				<button className="btn small stores-btn" style={{marginLeft: 'auto'}} aria-label="Check for new apps" title="Check for new apps" disabled={refresh.isPending} onClick={() => (haptic(5), refresh.mutate())}>
					{refresh.isPending ? <span className="spinner" /> : <Icon name="restart" size={17} />}
				</button>
				<button className="btn small stores-btn" aria-label="Community app stores" title="Community app stores" onClick={() => (haptic(5), setStores(true))}>
					<Icon name="store" size={17} />
					Stores
				</button>
			</div>
			{storeList.length > 1 && (
				<div className="chips store-picker" role="tablist" aria-label="App stores" onKeyDown={(e) => rovingKeyDown(e, TAB_SELECTOR, 'horizontal')}>
					{[{key: 'all', name: 'All stores', count: null as number | null}, ...storeList].map((st) => (
						<button
							key={st.key}
							role="tab"
							aria-selected={storeKey === st.key}
							tabIndex={storeKey === st.key ? 0 : -1}
							className={`chip${storeKey === st.key ? ' on' : ''}`}
							onClick={() => {
								haptic(5)
								setStoreKey(st.key)
								setCategory('all')
							}}
						>
							<Icon name="store" size={16} />
							{st.name}
							{st.count != null && <span className="store-count">{st.count}</span>}
						</button>
					))}
				</div>
			)}
			<SearchField value={q} onChange={setQ} placeholder={oneStore ? `Search ${oneStore.name}` : 'Search apps'} />
			<CategoryChips label="Categories">
				{['all', ...(oneStore ? [] : [PLUGINS]), ...categories].map((c) => (
					<button
						key={c}
						role="tab"
						aria-selected={active === c}
						tabIndex={active === c ? 0 : -1}
						className={`chip${active === c ? ' on' : ''}`}
						onClick={() => {
							haptic(5)
							setCategory(c)
						}}
					>
						<Icon name={c === 'all' ? 'all' : c === PLUGINS ? 'puzzle' : catIcon(c)} size={17} />
						{c === 'all' ? 'Discover' : c === PLUGINS ? 'Omarchy plugins' : label(c)}
					</button>
				))}
			</CategoryChips>
			{problem && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{problem}
				</div>
			)}
			{active === PLUGINS && <PluginBrowser q={q.trim()} />}
			{active !== PLUGINS && registry.isLoading && (
				<>
					<div className="skeleton" style={{height: 220, borderRadius: 26, marginBottom: 20}} />
					{Array.from({length: 4}, (_, i) => (
						<div key={i} className="skeleton" style={{height: 62, margin: '10px 0'}} />
					))}
				</>
			)}

			{browsing && featured.length > 0 && (
				<div className="featured">
					{featured.map((app) => (
						<FeaturedCard key={app.id} app={app} onPick={() => pick(app)} />
					))}
				</div>
			)}

			{browsing && newlyAdded.length > 0 && (
				<section>
					<div className="section-head">
						<h2>Newly added</h2>
					</div>
					<div className="shelf screen-list glass">
						{newlyAdded.map((app) => (
							<StoreItem key={app.id} app={app} installed={installed.get(app.id)} count={installsOf(app.id, installPlaces)} onPick={pick} onOpenInstalled={onOpenInstalled} />
						))}
					</div>
				</section>
			)}

			{active === PLUGINS
				? null
				: browsing
				? categories.slice(0, 8).map((c) => {
						const items = all.filter((a) => categoryOf(a.category) === c).slice(0, 9)
						if (items.length === 0) return null
						return (
							<section key={c}>
								<div className="section-head">
									<h2>{label(c)}</h2>
									<button className="link-btn" onClick={() => setCategory(c)}>
										See all
									</button>
								</div>
								<div className="shelf screen-list glass">
									{items.map((app) => (
										<StoreItem key={app.id} app={app} installed={installed.get(app.id)} count={installsOf(app.id, installPlaces)} onPick={pick} onOpenInstalled={onOpenInstalled} />
									))}
								</div>
							</section>
						)
					})
				: !registry.isLoading && !(problem && !registry.data) && (
						shown.length === 0 ? (
							<div className="glass empty">
								<span className="big">
									<Icon name="search" size={30} />
								</span>
								<b>No apps found</b>
								<span>Try a different search, or submit the app you’re looking for.</span>
								<a className="btn small" href={SUBMIT_APP_URL} target="_blank" rel="noopener noreferrer" style={{marginTop: 10}}>
									Submit an app
								</a>
							</div>
						) : (
						<div className="list-store screen-list glass" style={{marginTop: 4}}>
							{shown.map((app) => (
								<StoreItem key={app.id} app={app} installed={installed.get(app.id)} count={installsOf(app.id, installPlaces)} onPick={pick} onOpenInstalled={onOpenInstalled} />
							))}
						</div>
						)
					)}

			{browsing && !registry.isLoading && <SubmitApp compact />}

			{stores && (
				<CommunityStores
					owner={owner}
					onClose={() => setStores(false)}
					onView={(key) => {
						setStoreKey(key)
						setCategory('all')
						setStores(false)
					}}
					onImported={async (appId) => {
						setStores(false)
						const reg = await qc.fetchQuery({queryKey: ['appStore.registry'], queryFn: () => query<Registry>('appStore.registry'), staleTime: 0})
						const repo = reg.find((r) => r.apps.some((a) => a.id === appId))
						const app = repo?.apps.find((a) => a.id === appId)
						if (!app) return toast(`Imported. It’s in the App Store under ${COMPOSE_STORE_NAME}.`)
						toast(`${app.name} is ready to install`)
						pick({...app, repo: storeDisplayName(repo!.meta.name)}, true)
					}}
				/>
			)}

			{selected && (
				<StoreSheet
					key={`${selected.app.id}:${bound?.kind ?? 'any'}:${bound?.id ?? ''}`}
					app={selected.app}
					startInstall={selected.install}
					all={all}
					installed={installed}
					bound={bound}
					onSelect={(a) => setSelected({app: a})}
					onClose={() => setSelected(null)}
					onTerminal={onTerminal}
				/>
			)}
		</div>
	)
}

const MODC_URL = 'https://github.com/MyOwnDataCenter/Modc-app-store'
const SUBMIT_APP_URL = `${MODC_URL}/issues/new?template=submit-app.yml`
const SUBMIT_GUIDE_URL = `${MODC_URL}/blob/main/CONTRIBUTING.md`
const SUGGESTED_STORES = [
	{
		url: 'https://github.com/MyOwnDataCenter/app-store',
		name: 'My Own Data Center',
		blurb: 'Google Chrome and Brave browsers that run on your server and stream to any device.',
	},
	{
		url: MODC_URL,
		name: 'MODC community',
		blurb: 'Apps submitted by the community, checked automatically and reviewed before they’re added.',
	},
	{
		url: 'https://github.com/runtipi/runtipi-appstore',
		name: 'Runtipi',
		blurb: 'About 260 Docker Compose apps, updated daily. A few need settings this App Store can’t ask for yet; those say so.',
	},
]

function SubmitApp({compact = false}: {compact?: boolean}) {
	return (
		<div className={`glass card submit-app${compact ? ' compact' : ''}`}>
			<span className="row-ico" style={{'--c': 'var(--accent)'} as CSSProperties}>
				<Icon name="upload" size={19} />
			</span>
			<span className="main">
				<b>{compact ? 'Don’t see an app?' : 'Have an app to share?'}</b>
				<span className="muted">Submit it to the Modc App Store. Fill in a short form, or open a pull request with two files.</span>
			</span>
			<span className="submit-app-actions">
				<a className="btn small primary" href={SUBMIT_APP_URL} target="_blank" rel="noopener noreferrer">
					Submit an app
				</a>
				{!compact && (
					<a className="btn small" href={SUBMIT_GUIDE_URL} target="_blank" rel="noopener noreferrer">
						How it works
					</a>
				)}
			</span>
		</div>
	)
}
function CommunityStores({owner, onClose, onView, onImported}: {owner: boolean; onClose: () => void; onView: (key: string) => void; onImported?: (appId: string) => void}) {
	const qc = useQueryClient()
	const toast = useToast()
	const repos = useQuery({queryKey: ['appStore.repositories'], queryFn: () => query<StoreRepo[]>('appStore.repositories')})
	const [url, setUrl] = useState('')
	const [token, setToken] = useState('')
	const [username, setUsername] = useState('')
	const [removing, setRemoving] = useState<string | null>(null)
	const refresh = () => {
		qc.invalidateQueries({queryKey: ['appStore.repositories']})
		qc.invalidateQueries({queryKey: ['appStore.registry']})
	}
	const add = useMutation({
		mutationFn: (input: string | {url: string; token?: string; username?: string}) => {
			const payload = typeof input === 'string' ? {url: input} : input
			return mutate('appStore.addRepository', payload)
		},
		onSuccess: () => {
			toast('Store added. Its apps are now in the App Store.')
			setUrl('')
			setToken('')
			setUsername('')
			refresh()
		},
		onError: (e) => toast((e as Error).message, true),
	})
	const remove = useMutation({
		mutationFn: (u: string) => mutate('appStore.removeRepository', {url: u}),
		onSuccess: () => {
			toast('Store removed')
			setRemoving(null)
			refresh()
		},
		onError: (e) => toast((e as Error).message, true),
	})
	const community = repos.data ?? []
	const suggestions = remainingSuggestedStores(SUGGESTED_STORES, repos.data ?? [])
	const valid = validCommunityStoreUrl(url)
	return (
		<Sheet open onClose={onClose} label="Community app stores">
			<SheetHeader
				icon={
					<span className="sheet-icon" style={{background: 'var(--accent)'}}>
						<Icon name="store" size={28} />
					</span>
				}
				title="Community stores"
				subtitle="Extra app catalogs from other developers"
				onClose={onClose}
			/>
			<div className="screen">
				<p className="prose" style={{margin: '0 0 14px'}}>
					{owner
						? 'Community stores aren’t reviewed. Their apps run on your server like any other app, so only add stores from developers you trust.'
						: 'Only the owner can add or remove a store.'}
				</p>
				{repos.isLoading && (
					<div className="glass card" style={{display: 'flex', gap: 12, alignItems: 'center', borderRadius: 18}}>
						<span className="spinner" /> Loading your stores…
					</div>
				)}
				{community.length > 0 && (
					<>
						<h4 className="list-head">Added</h4>
						<div className="glass group">
							{community.map((r) => (
								<div key={r.url} className="row static">
									<span className="row-ico" style={{'--c': 'var(--blue)'} as CSSProperties}>
										<Icon name="store" size={19} />
									</span>
									<span className="main">
										<b>{storeDisplayName(r.meta.name)}</b>
										<span className="mono muted" style={{fontSize: 12, wordBreak: 'break-all'}}>{r.url}</span>
										{r.authenticated && <span className="muted" style={{fontSize: 12}}>Uses an access token</span>}
									</span>
									<button className="btn small" onClick={() => (haptic(5), onView(r.url))} aria-label={`View ${storeDisplayName(r.meta.name)}’s apps`}>
										View apps
									</button>
									{owner && (removing === r.url ? (
										<button className="btn small danger" disabled={remove.isPending} onClick={() => remove.mutate(r.url)}>
											{remove.isPending ? 'Removing…' : 'Remove'}
										</button>
									) : (
										<button className="btn small" onClick={() => setRemoving(r.url)} aria-label={`Remove ${storeDisplayName(r.meta.name)}`}>
											Remove
										</button>
									))}
								</div>
							))}
						</div>
						{removing && <p className="muted" style={{fontSize: 13, margin: '8px 4px 0'}}>Apps you installed from it keep running; they just won’t get updates.</p>}
					</>
				)}
				{owner && suggestions.length > 0 && (
					<>
						<h4 className="list-head">Suggested</h4>
						<div className="glass group">
							{suggestions.map((sg) => (
								<div key={sg.url} className="row static">
									<span className="row-ico" style={{'--c': 'var(--accent)'} as CSSProperties}>
										<Icon name="store" size={19} />
									</span>
									<span className="main">
										<b>{storeDisplayName(sg.name)}</b>
										<span className="muted" style={{fontSize: 13}}>{sg.blurb}</span>
									</span>
									<button className="btn small primary" disabled={add.isPending} onClick={() => add.mutate(sg.url)}>
										{add.isPending && add.variables === sg.url ? 'Adding…' : 'Add'}
									</button>
								</div>
							))}
						</div>
					</>
				)}
				{owner && (
					<>
						<h4 className="list-head">Add by link</h4>
						<form
							className="store-add"
							onSubmit={(e) => {
								e.preventDefault()
								if (!valid) return
								const next = url.trim()
								const secret = token.trim()
								const user = username.trim()
								add.mutate(secret ? {url: next, token: secret, ...(user ? {username: user} : {})} : {url: next})
							}}
						>
							<div className="store-add-row">
								<div className="field">
									<input
										type="url"
										inputMode="url"
										autoCapitalize="off"
										autoCorrect="off"
										spellCheck={false}
										placeholder="https://github.com/someone/app-store"
										value={url}
										onChange={(e) => setUrl(e.target.value)}
										aria-label="Community app store link"
									/>
								</div>
								<button className="btn primary" type="submit" disabled={!valid || add.isPending}>
									{add.isPending && (typeof add.variables === 'string' ? add.variables === url.trim() : add.variables?.url === url.trim()) ? 'Adding…' : 'Add'}
								</button>
							</div>
							<details className="store-add-auth">
								<summary>Private store? Add an access token</summary>
								<p className="muted">A read-only token is enough. GitLab deploy tokens also need the username GitLab showed, such as gitlab+deploy-token-1.</p>
								<div className="field">
									<input
										type="text"
										autoCapitalize="off"
										autoCorrect="off"
										spellCheck={false}
										autoComplete="off"
										placeholder="Username (optional)"
										value={username}
										onChange={(e) => setUsername(e.target.value)}
										aria-label="Store username"
									/>
								</div>
								<div className="field">
									<input
										type="password"
										autoComplete="new-password"
										spellCheck={false}
										placeholder="Access token"
										value={token}
										onChange={(e) => setToken(e.target.value)}
										aria-label="Store access token"
									/>
								</div>
							</details>
						</form>
						{add.isPending && <p className="muted" style={{fontSize: 13, margin: '8px 4px 0'}}>Downloading the store’s catalog. This can take a minute.</p>}
					</>
				)}
				{owner && onImported && (
					<>
						<h4 className="list-head">Import Docker Compose</h4>
						<ImportCompose onImported={onImported} />
					</>
				)}
				<h4 className="list-head">Submit an app</h4>
				<SubmitApp />
			</div>
		</Sheet>
	)
}

const COMPOSE_STORE_NAME = 'Imported Docker Compose'
function RemoveComposeImport({app, onRemoved}: {app: StoreApp; onRemoved: () => void}) {
	const user = useUser()
	const qc = useQueryClient()
	const toast = useToast()
	const confirm = useConfirm()
	const remove = useMutation({
		mutationFn: () => mutate('apps.removeComposeImport', {appId: app.id}),
		onSuccess: async () => {
			toast(`${app.name} removed from the App Store`)
			await qc.invalidateQueries({queryKey: ['appStore.registry']})
			onRemoved()
		},
		onError: (e) => toast((e as Error).message, true),
	})
	if (!isOwner(user.data)) return null
	return (
		<div style={{marginBottom: 14}}>
			<button
				type="button"
				className="btn"
				disabled={remove.isPending}
				onClick={async () => {
					const ok = await confirm({title: `Remove ${app.name}?`, body: 'It leaves the App Store. An installed copy stays until you uninstall it.', confirm: 'Remove', danger: true, icon: 'trash'})
					if (ok) remove.mutate()
				}}
			>
				<Icon name="trash" size={18} />
				{remove.isPending ? 'Removing…' : 'Remove from App Store'}
			</button>
		</div>
	)
}

function ImportCompose({onImported}: {onImported: (appId: string) => void}) {
	const toast = useToast()
	const [name, setName] = useState('')
	const [text, setText] = useState('')
	const file = useRef<HTMLInputElement>(null)
	const imp = useMutation({
		mutationFn: () => mutate<{appId: string; name: string; port: number | null}>('apps.importCompose', {name: name.trim(), compose: text}),
		onSuccess: (r) => {
			setName('')
			setText('')
			onImported(r.appId)
		},
		onError: (e) => toast((e as Error).message, true),
	})
	const choose = async (f: File | undefined) => {
		if (!f) return
		if (f.size > 200_000) return toast('That file is too large to be a Compose file', true)
		setText(await f.text())
		if (!name.trim()) {
			const base = f.name.replace(/\.(ya?ml)$/i, '').replace(/^(docker-)?compose$/i, '')
			if (base) setName(base)
		}
	}
	const ready = !!name.trim() && !!text.trim() && !imp.isPending
	return (
		<form
			className="glass card compose-import"
			onSubmit={(e) => {
				e.preventDefault()
				if (ready) imp.mutate()
			}}
		>
			<p className="muted" style={{margin: 0, fontSize: 13}}>
				Paste a docker-compose.yml or choose the file. It runs like any app here: its page behind sign-in, its own data folder, and you choose what it may use before it installs.
			</p>
			<div className="field">
				<input placeholder="App name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} aria-label="App name" />
			</div>
			<div className="field">
				<textarea
					className="mono"
					rows={8}
					spellCheck={false}
					autoCapitalize="off"
					autoCorrect="off"
					placeholder={'services:\n  web:\n    image: nginx\n    ports:\n      - "8080:80"'}
					value={text}
					onChange={(e) => setText(e.target.value)}
					aria-label="Docker Compose file"
				/>
			</div>
			<input ref={file} type="file" accept=".yml,.yaml,text/yaml,application/x-yaml" hidden onChange={(e) => (choose(e.target.files?.[0]), (e.target.value = ''))} />
			<div className="compose-import-actions">
				<button type="button" className="btn small" onClick={() => file.current?.click()}>
					<Icon name="upload" size={16} />
					Choose file
				</button>
				<button type="submit" className="btn primary" disabled={!ready}>
					{imp.isPending ? 'Importing…' : 'Import'}
				</button>
			</div>
		</form>
	)
}

function StoreItem({
	app,
	installed,
	count = 0,
	onPick,
	onOpenInstalled,
}: {
	app: StoreApp
	installed?: UserApp
	count?: number
	onPick: (app: StoreApp, install?: boolean) => void
	onOpenInstalled: (app: UserApp) => void
}) {
	const machines = machineCountLabel(count)
	const risks = storeRiskHints(app)
	return (
		<div className="store-item">
			<button className="store-main" onClick={() => onPick(app)}>
				<AppIcon src={app.icon} name={app.name} size={58} />
				<span className="t">
					<b>
						{app.name}
						{machines && (
							<span className="count-machines" style={{marginLeft: 6, fontSize: 12}} aria-label={`On ${machines} machines`}>
								{machines}
							</span>
						)}
					</b>
					<span>{app.tagline}</span>
					{(app.repo || risks.length > 0) && (
						<span className="store-trust">
							{app.repo && <span className="store-source">{app.repo}</span>}
							{risks.map((hint) => (
								<span key={hint} className="store-risk">
									{hint}
								</span>
							))}
						</span>
					)}
				</span>
			</button>
			<span className="end">
				{installed ? (
					<button className="btn get open" onClick={() => onOpenInstalled(installed)} aria-label={`Open ${app.name}`}>
						{isAppBusy(installed.state) ? <><span className="spinner" style={{width: 14, height: 14}} /><span className="sr-only">Open</span></> : 'Open'}
					</button>
				) : (
					<button className="btn get primary" onClick={() => onPick(app, true)} aria-label={`Get ${app.name}`} disabled={app.compatible === false || !!app.unsupported}>
						Get
					</button>
				)}
			</span>
		</div>
	)
}

function FeaturedCard({app, onPick}: {app: StoreApp; onPick: () => void}) {
	const detail = useStoreApp(app)
	const shot = app.gallery?.[0] ?? detail.data?.gallery?.[0]
	return (
		<button className="feature" onClick={onPick}>
			{shot ? <img src={shot} alt="" loading="lazy" decoding="async" /> : null}
			<span className="scrim-b" />
			<span className="tag">{label(app.category ?? 'Featured')}</span>
			<span className="meta">
				<AppIcon src={app.icon} name={app.name} size={44} />
				<span className="t">
					<b>{app.name}</b>
					<span>{app.tagline}</span>
				</span>
			</span>
		</button>
	)
}

const MACHINE_SLOTS: {id: InstallTargetFilter; label: string}[] = [
	{id: 'all', label: 'All'},
	{id: 'physical', label: 'Physical'},
	{id: 'virtual', label: 'Virtual'},
]

function InstallFrame({className, hidden, children}: {className: string; hidden: boolean; children: ReactNode}) {
	const ref = useRef<HTMLDivElement>(null)
	useEffect(() => {
		ref.current?.toggleAttribute('inert', hidden)
	}, [hidden])
	return (
		<div ref={ref} className={`sheet store-wizard-frame ${className}`} aria-hidden={hidden}>
			<div className="sheet-chrome">
				<span className="grabber" />
			</div>
			<div className="sheet-scroll">{children}</div>
		</div>
	)
}

function StoreSheet({
	app,
	startInstall,
	all,
	installed,
	bound,
	onSelect,
	onClose,
	onTerminal,
}: {
	app: StoreApp
	startInstall?: boolean
	all: StoreApp[]
	installed: Map<string, UserApp>
	bound: StoreBinding | null
	onSelect: (a: StoreApp) => void
	onClose: () => void
	onOpenApp?: (app: UserApp) => void
	onTerminal?: (input: string) => void
}) {
	const boot = useBootstrap()
	const machines = useMachines()
	const computers = useSwarm()
	const cpu = useCpu()
	const memory = useMemory()
	const disk = useDisk()
	const targets = useMemo(
		() =>
			pickerInstallTargets({
				serverName: boot.server?.device || 'This server',
				computers: (computers.data ?? []).filter((a) => !a.guestOf && !isContainerAgent(a)).map(computerInstallInput),
				guests: (machines.data ?? []).map((m) => guestInstallInput({id: m.id, name: m.name, state: m.state, connector: (computers.data ?? []).some((a) => a.guestOf === m.id && a.online)})),
			}),
		[boot.server?.device, computers.data, machines.data],
	)
	const boundTarget = bound ? (targets.find((t) => t.id === bound.id && t.kind === bound.kind) ?? null) : null
	const listsSettled = installListsSettled(machines.isPending, computers.isPending)
	const desk = useDesktop()
	const openTerminal = desk ? (input: string) => openMachineTerminal(desk, {kind: 'server', input}) : onTerminal
	const toast = useToast()
	const action = useAction()
	const power = useMachineAction()
	const [page, setPage] = useState<InstallWizardPage>('about')
	const [cover, setCover] = useState<InstallWizardPage | null>(null)
	const [chosenId, setChosenId] = useState<string | null>(bound?.id ?? null)
	const [lanIdentity, setLanIdentity] = useState(false)
	const [lanName, setLanName] = useState('')
	const [machineQuery, setMachineQuery] = useState('')
	const [machineSlot, setMachineSlot] = useState<InstallTargetFilter>('all')
	const [startingId, setStartingId] = useState<string | null>(null)
	const [choice, setChoice] = useState<ReviewInstallInput | null>(null)
	const [settingsKept, setSettingsKept] = useState(false)
	const [settingsFor, setSettingsFor] = useState('')
	const motionOk = useRef(typeof matchMedia !== 'function' || !matchMedia('(prefers-reduced-motion: reduce)').matches)
	const wizardRef = useRef<HTMLDivElement>(null)
	void startInstall
	useEffect(() => {
		const next = keepStartedChoice(startingId, chosenId, targets.find((row) => row.id === startingId)?.ability === 'ready')
		if (next.startingId !== startingId) setStartingId(next.startingId)
		if (next.chosenId !== chosenId) setChosenId(next.chosenId)
	}, [startingId, chosenId, targets])
	const readyCount = readyInstallCount(targets)
	useEffect(() => {
		if (bound || chosenId || !listsSettled || installAsksForMachine(false, readyCount)) return
		const only = targets.find((row) => row.ability === 'ready')
		if (only) setChosenId(only.id)
	}, [bound, chosenId, listsSettled, readyCount, targets])
	useEffect(() => {
		if (!cover) return
		const timer = window.setTimeout(() => setCover(null), 800)
		return () => window.clearTimeout(timer)
	}, [cover, page])
	useEffect(() => {
		wizardRef.current?.querySelector('.store-wizard-frame.depth-0 .sheet-scroll, .store-wizard-frame.stack-enter .sheet-scroll')?.scrollTo({top: 0})
		const frame = wizardRef.current?.querySelector<HTMLElement>('.store-wizard-frame.depth-0, .store-wizard-frame.stack-enter')
		const next = frame?.querySelector<HTMLButtonElement>('.store-wizard-nav .btn:not([disabled])')
		const back = frame?.querySelector<HTMLButtonElement>('.round-btn[aria-label="Back"]')
		;(next ?? back)?.focus()
	}, [page])
	const [more, setMore] = useState(false)
	const proseRef = useRef<HTMLDivElement>(null)
	const [clipped, setClipped] = useState(false)
	const detail = useStoreApp(app, {detail: true})
	const website = detail.data?.website ?? app.website
	const view = {
		...app,
		description: detail.data?.description ?? app.description,
		gallery: detail.data?.gallery ?? app.gallery,
		website: typeof website === 'string' && /^https?:\/\//i.test(website) ? website : undefined,
		releaseNotes: detail.data?.releaseNotes ?? app.releaseNotes,
	}
	useLayoutEffect(() => {
		const el = proseRef.current
		if (!el || more || page !== 'about') return
		const measure = () => setClipped(isClamped(el))
		measure()
		const watch = new ResizeObserver(measure)
		watch.observe(el)
		return () => watch.disconnect()
	}, [view.description, more, page])

	const live = installed.get(app.id)
	const covered = (id: string) => installed.has(id) || [...installed.keys()].some((k) => all.find((a) => a.id === k)?.implements?.includes(id))
	const missingDeps = (app.needs ?? app.dependencies ?? []).filter((d) => !covered(d))
	const incompatible = app.compatible === false || !!app.unsupported
	const canInstall = !live && !incompatible
	const chosen = targets.find((t) => t.id === chosenId) ?? (bound ? boundTarget : null)
	const lanPhysical = chosen?.kind !== 'guest'
	const lanHostId = chosen?.kind === 'computer' ? chosen.id : 'server'
	const lanLink = useQuery({
		queryKey: ['apps.hostLan', lanHostId],
		queryFn: () => query<{wiredLan?: boolean}>('apps.hostLan', lanHostId !== 'server' ? {hostId: lanHostId} : undefined),
		enabled: canInstall && lanPhysical,
		staleTime: 15_000,
	})
	const wired = lanPhysical && lanLink.data?.wiredLan === true
	const lanOn = wired && lanIdentity
	const serverHostname = useQuery({
		queryKey: ['system.getHostname'],
		queryFn: () => query<string>('system.getHostname'),
		enabled: canInstall && lanPhysical,
		staleTime: 15_000,
	})
	const destLanHost = chosen?.kind === 'computer'
		? ((computers.data ?? []).find((agent) => agent.id === chosen.id)?.info?.hostname ?? '')
		: (serverHostname.data ?? '')
	const generatedLanName = generatedAppLanName(app.id, destLanHost)
	const lanNameSeeded = useRef(false)
	const lastGeneratedLanName = useRef('')
	useEffect(() => {
		if (!lanOn) {
			lanNameSeeded.current = false
			lastGeneratedLanName.current = ''
			return
		}
		setLanName((current) => (!lanNameSeeded.current || current === lastGeneratedLanName.current ? generatedLanName : current))
		lanNameSeeded.current = true
		lastGeneratedLanName.current = generatedLanName
	}, [lanOn, generatedLanName])
	const chosenReady = chosen?.ability === 'ready'
	const machineName = bound?.name || chosen?.name || ''
	const named = machineName !== ''
	const shownTargets = filterInstallTargets(targets, machineQuery, machineSlot)
	const asks = installAsksForMachine(Boolean(bound), readyCount)
	const showList = showInstallPicker(Boolean(bound), asks, Boolean(chosenReady), chosenId != null)
	const liveUrl = live ? appUrl(live, boot.server!.host) : null
	const preview = useInstallReview(chosenReady ? app.id : null, [], chosen?.id)
	const machineKey = chosen?.id ?? ''
	const reviewHasSettings = installHasSettings(preview.data)
	const settingsStep = settingsAfterMachine(settingsKept, settingsFor, machineKey, preview.isSuccess, reviewHasSettings)
	if (settingsStep.machine !== settingsFor) setSettingsFor(settingsStep.machine)
	if (settingsStep.kept !== settingsKept) setSettingsKept(settingsStep.kept)
	if (settingsStep.clearChoice && choice) setChoice(null)
	const hasSettings = settingsStep.kept
	const pages = installWizardPages(hasSettings)
	useEffect(() => {
		const settled = installWizardSettle(pages, page)
		if (settled !== page) setPage(settled)
	}, [pages, page])
	const downloadKnown = app.installSize != null && app.installSize > 0
	const capacity = useMemo(() => {
		if (!chosen) return null
		if (chosen.kind === 'server') return serverCapacity({threads: cpu.data?.threads, memoryBytes: memory.data?.size, freeBytes: disk.data?.available})
		if (chosen.kind === 'computer') return swarmCapacity((computers.data ?? []).find((agent) => agent.id === chosen.id)?.metrics)
		const guest = (machines.data ?? []).find((row) => row.id === chosen.id)
		return mergeCapacity(swarmCapacity(guestAgent(computers.data ?? [], chosen.id)?.metrics), configuredGuestCapacity(guest))
	}, [chosen, cpu.data, memory.data, disk.data, computers.data, machines.data])
	const installInput = !chosenReady || !named ? null : hasSettings ? choice : preview.isSuccess && preview.data ? reviewInstallInput(preview.data, true, {}, false) : null
	const go = (next: InstallWizardPage) => {
		if (next === page) return
		if (motionOk.current) setCover(page)
		setPage(next)
	}
	const forward = () => {
		if (page === 'about') {
			go('destination')
			return
		}
		if (page === 'destination') {
			go(installWizardMove(pages, 'destination', 1))
			return
		}
		if (page === 'settings') go('install')
	}
	const startGuest = (target: InstallTarget) => {
		if (!target.start) return
		haptic(8)
		setChosenId(target.id)
		setStartingId(target.id)
		power.mutate({
			path: target.start === 'resume' ? 'machines.resume' : 'machines.start',
			input: {id: target.id},
			done: target.start === 'resume' ? `${target.name} resumed` : `${target.name} is starting`,
		})
	}
	const runInstall = () => {
		const target = confirmInstallTarget(chosen)
		if (!target || !installInput) {
			if (!target) go('destination')
			return
		}
		action.mutate(
			{
				path: 'apps.install',
				input: {appId: app.id, ...installInput, target, ...(lanOn ? {lanIdentity: true, lanName} : {})},
				...(target === 'server'
					? {adding: [...missingDeps.map((d) => all.find((a) => a.id === d)).filter((a): a is StoreApp => !!a), app].map((a) => ({id: a.id, name: a.name, icon: a.icon}))}
					: {}),
				done: `Installing ${app.name}…`,
			},
			{onSuccess: () => setPage('about')},
		)
	}
	const frame = (id: InstallWizardPage) => {
		const to = installWizardDepth(pages, page, id)
		const motion = cover != null && cover !== page && motionOk.current
		const from = motion && cover ? installWizardDepth(pages, cover, id) : to
		if (!motion) return to == null ? 'is-idle' : `depth-${to}`
		if (from == null && to === 0) return 'stack-enter'
		if (to == null && from === 0) return 'stack-exit'
		if (to == null && from === 2) return 'stack-bury'
		if (from == null && to === 2) return 'stack-unbury'
		if (from != null && to != null && from !== to) return `stack-${from}-${to}`
		return to == null ? 'is-idle' : `depth-${to}`
	}
	const visible = (id: InstallWizardPage) => id === page || id === cover
	const reviewState = preview.isError ? 'error' : preview.isSuccess ? 'success' : 'pending'
	const nextDisabled = page === 'destination' ? !destinationCanContinue(Boolean(chosenReady), reviewState) : page === 'settings' ? choice == null : false
	const detailPerms = Array.isArray(detail.data?.permissions) ? detail.data!.permissions : app.permissions
	const riskHints = storeRiskHints({oidc: app.oidc ?? detail.data?.oidc, caution: app.caution, permissions: detailPerms})
	const sourceName = storeDisplayName(app.repo)
	const frameHead = (id: InstallWizardPage) => (
		<SheetHeader
			icon={
				<>
					{id !== 'about' && (
						<button type="button" className="round-btn" aria-label="Back" onClick={() => go(installWizardMove(pages, page, -1))}>
							<Icon name="back" size={18} stroke={2.2} />
						</button>
					)}
					<AppIcon src={app.icon} name={app.name} size={72} />
				</>
			}
			title={app.name}
			subtitle={app.developer ?? sourceName}
			onClose={onClose}
		/>
	)
	const frameAction = (id: InstallWizardPage) => {
		if (!canInstall) return null
		if (id === 'install') {
			return (
				<div className="store-wizard-nav">
					<button type="button" className="btn primary block" disabled={id === page && (!installInput || action.isPending)} onClick={runInstall}>
						{action.isPending && page === 'install' ? <span className="spinner" /> : <Icon name="download" size={20} />}
						Install Now
					</button>
				</div>
			)
		}
		return (
			<div className="store-wizard-nav">
				<button type="button" className="btn primary block" disabled={id === page && nextDisabled} onClick={forward}>
					Next
				</button>
			</div>
		)
	}

	return (
		<Sheet bare open onClose={onClose} label={app.name}>
			<div className="store-wizard" ref={wizardRef}>
				<InstallFrame className={frame('about')} hidden={page !== 'about'}>
					{frameHead('about')}
					{live ? (
						<div className="primary-row">
							{isAppBusy(live.state) ? (
								<div className="glass card" style={{flex: 1, display: 'flex', alignItems: 'center', gap: 12, borderRadius: 18}}>
									<span className="spinner" style={{color: 'var(--accent-text)'}} />
									<span style={{flex: 1, fontWeight: 600, textTransform: 'capitalize'}}>
										{live.state}… {live.progress ? `${live.progress}%` : ''}
									</span>
								</div>
							) : (
								<>
									<button
										className="btn"
										disabled={!liveUrl}
										onClick={() => {
											haptic(6)
											onClose()
											if (desk) desk.launch(live)
											else if (liveUrl) {
												toast(`Opening ${live.name ?? app.name}…`)
												openApp(live, liveUrl, {
													onWaiting: (() => {
														let lastShown = 0
														return (sec: number) => {
															const next = nextStartingToast(sec, lastShown)
															lastShown = next.lastShown
															if (next.show) toast(`${live.name ?? app.name} is still starting (${sec}s)…`)
														}
													})(),
												}).then(
													(r) => !r.opened && toast(explainProbe(live.name ?? app.name, r.probe) ?? `${live.name ?? app.name} didn’t answer in time.`, true),
												)
											}
										}}
									>
										<Icon name="open" size={20} />
										Open
									</button>
									<span style={{display: 'flex', alignItems: 'center'}}>
										<StatusPill {...appStatus(live.state)} />
									</span>
								</>
							)}
						</div>
					) : (
						incompatible && (
							<div className="error" role="alert">
								<Icon name="alert" size={18} />
								{app.unsupported ?? 'This app needs a newer version of My Own Data Center.'}
							</div>
						)
					)}
					{canInstall && missingDeps.length > 0 && (
						<div className="glass" style={{marginBottom: 16, borderRadius: 18, overflow: 'hidden'}}>
							<div style={{padding: '14px 16px 4px', fontSize: 13, fontWeight: 650, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.05em'}}>
								Needs {missingDeps.length > 1 ? 'these apps' : 'this app'} · installed with it
							</div>
							{missingDeps.map((d) => {
								const dep = all.find((a) => a.id === d)
								return (
									<button key={d} className="row" style={{minHeight: 60}} onClick={() => dep && onSelect(dep)} disabled={!dep}>
										<AppIcon src={dep?.icon} name={dep?.name ?? d} size={38} />
										<span className="main">
											<b>{dep?.name ?? d}</b>
											{dep?.tagline && <span>{dep.tagline}</span>}
										</span>
										<Icon name="chevron" size={18} className="chev" />
									</button>
								)
							})}
						</div>
					)}
					{(app.repo || riskHints.length > 0) && !live && (
						<div className="store-trust detail" style={{marginBottom: 14}}>
							{app.repo && <span className="store-source">From {sourceName}</span>}
							{riskHints.map((hint) => (
								<span key={hint} className="store-risk">
									{hint}
								</span>
							))}
						</div>
					)}
					{app.repo === COMPOSE_STORE_NAME && !live && <RemoveComposeImport app={app} onRemoved={onClose} />}
					{app.caution && !live && (
						<div className="glass card" style={{display: 'flex', gap: 12, alignItems: 'center', marginBottom: 16, borderRadius: 18}}>
							<span className="row-ico" style={{'--c': 'var(--blue)'} as React.CSSProperties}>
								<Icon name="info" size={18} />
							</span>
							<span style={{fontSize: 14.5}}>{app.caution}</span>
						</div>
					)}
					{app.oidc?.supported && (
						<div className="glass card" style={{display: 'flex', gap: 12, alignItems: 'center', marginBottom: 16, borderRadius: 18}}>
							<span className="row-ico" style={{'--c': 'var(--accent)'} as React.CSSProperties}>
								<Icon name="key" size={18} />
							</span>
							<span style={{fontSize: 14}}>
								<b>Sign in with My Own Data Center</b> · {app.oidc.mode === 'auto' ? 'Accounts and two-factor on this server can sign into this app' : 'Pre-registers an OIDC client so you can paste credentials after install'}
							</span>
						</div>
					)}
					<div className="store-stats">
						<div>
							<small>Version</small>
							<b>{app.version ?? '–'}</b>
						</div>
						<div>
							<small>Category</small>
							<b>
								<Icon name={catIcon(app.category ?? '')} size={15} />
								{app.category ? label(app.category).split(' ')[0] : '–'}
							</b>
						</div>
						<div>
							<small>Size</small>
							<b>{app.installSize ? bytes(app.installSize, 0) : '–'}</b>
						</div>
					</div>
					{app.tagline && <p style={{margin: '0 0 16px', fontSize: 17, fontWeight: 600, letterSpacing: '-0.01em'}}>{app.tagline}</p>}
					{(view.gallery?.length ?? 0) > 0 && (
						<div className="gallery">
							{view.gallery!.slice(0, 6).map((src) => (
								<img key={src} src={src} alt="" loading="lazy" decoding="async" />
							))}
						</div>
					)}
					{view.description && (
						<>
							<div ref={proseRef} className={`prose${more ? '' : ' clamp'}`}>
								{view.description}
							</div>
							{!more && clipped && (
								<button className="link-btn" style={{paddingLeft: 0}} onClick={() => setMore(true)}>
									More
								</button>
							)}
						</>
					)}
					{view.website && (
						<p className="footer-note" style={{textAlign: 'left', marginTop: 18}}>
							<a href={view.website} target="_blank" rel="noreferrer">
								{view.website.replace(/^https?:\/\//, '')}
							</a>
						</p>
					)}
					{app.repo && <p className="footer-note" style={{textAlign: 'left', marginTop: 18}}>From {sourceName}</p>}
					{frameAction('about')}
				</InstallFrame>
				<InstallFrame className={frame('destination')} hidden={page !== 'destination'}>
					{frameHead('destination')}
					<div className="store-machine-pick">
						<div className="section-head" style={{margin: '0 0 8px'}}>
							<h2>Install on</h2>
						</div>
						{!listsSettled ? (
							<div className="glass card" style={{display: 'flex', gap: 12, alignItems: 'center', borderRadius: 18}}>
								<span className="spinner" /> Checking machines…
							</div>
						) : bound ? (
							<div className="glass group">
								<div className="row static">
									<span className="main">
										<b>{bound.name}</b>
										<span>{boundTarget?.reason || (boundTarget ? installKindLabel(boundTarget.kind) : `${bound.name} isn’t available for an install.`)}</span>
									</span>
									{boundTarget?.start && (
										<button type="button" className="btn small" disabled={power.isPending && startingId === boundTarget.id} onClick={() => startGuest(boundTarget)}>
											{power.isPending && startingId === boundTarget.id ? <span className="spinner" /> : boundTarget.start === 'resume' ? 'Resume' : 'Start'}
										</button>
									)}
								</div>
							</div>
						) : showList ? (
							<>
								<FilterBar
									query={machineQuery}
									onQuery={setMachineQuery}
									queryLabel="Find a machine"
									placeholder="Name"
									slotsLabel="Which machines"
									slots={MACHINE_SLOTS.map((slot) => ({id: slot.id, label: slot.label, pressed: machineSlot === slot.id}))}
									onSlot={setMachineSlot}
								/>
								{shownTargets.length === 0 ? (
									<p className="quiet">No machines match.</p>
								) : (
									<div className="glass group store-machine-list">
										{shownTargets.map((t) =>
											t.ability === 'ready' ? (
												<button key={`${t.kind}:${t.id}`} type="button" className="row" aria-pressed={chosenId === t.id} onClick={() => setChosenId(t.id)}>
													<span className="main">
														<b>{t.name}</b>
														<span>{installKindLabel(t.kind)}</span>
													</span>
												</button>
											) : (
												<div key={`${t.kind}:${t.id}`} className="row static" aria-pressed={chosenId === t.id} onClick={() => setChosenId(t.id)}>
													<span className="main">
														<b>{t.name}</b>
														<span>{t.reason}</span>
													</span>
													{t.start && (
														<button type="button" className="btn small" disabled={power.isPending && startingId === t.id} onClick={(e) => (e.stopPropagation(), startGuest(t))}>
															{power.isPending && startingId === t.id ? <span className="spinner" /> : t.start === 'resume' ? 'Resume' : 'Start'}
														</button>
													)}
												</div>
											),
										)}
									</div>
								)}
							</>
						) : chosen ? (
							<div className="glass group">
								<div className="row static">
									<span className="main">
										<b>{chosen.name}</b>
										<span>{chosen.reason || installKindLabel(chosen.kind)}</span>
									</span>
									{chosen.start && (
										<button type="button" className="btn small" disabled={power.isPending && startingId === chosen.id} onClick={() => startGuest(chosen)}>
											{power.isPending && startingId === chosen.id ? <span className="spinner" /> : chosen.start === 'resume' ? 'Resume' : 'Start'}
										</button>
									)}
								</div>
							</div>
						) : (
							<p className="quiet">{chosenId ? 'That computer isn’t available for an install.' : 'No machine is available.'}</p>
						)}
						{capacity && (
							<div className="glass group" style={{marginTop: 16}}>
								<div className="row static">
									<span className="main">
										<b>CPU</b>
										<span>{capacity.cores == null ? 'Not known' : plural(capacity.cores, 'core')}</span>
									</span>
								</div>
								<div className="row static">
									<span className="main">
										<b>Memory</b>
										<span>{capacity.memoryBytes == null ? 'Not known' : bytes(capacity.memoryBytes, 1, 1024)}</span>
									</span>
								</div>
								<div className="row static">
									<span className="main">
										<b>Storage</b>
										<span>
											{capacity.freeBytes == null ? storageFitText(storageFit(null, app.installSize), downloadKnown) : `${bytes(capacity.freeBytes, 0)} free. ${storageFitText(storageFit(capacity.freeBytes, app.installSize), downloadKnown)}`}
										</span>
									</span>
								</div>
							</div>
						)}
						{listsSettled && (machines.isError || computers.isError) && <p className="footer-note" style={{textAlign: 'left'}}>Some machines couldn’t be listed. This server can still take the install.</p>}
						{chosenReady && preview.isPending && <p className="footer-note" style={{textAlign: 'left'}}>Checking what it needs…</p>}
						{chosen?.start && !chosenReady && <p className="footer-note" style={{textAlign: 'left'}}>Start it to continue.</p>}
						{preview.isError && (
							<p className="footer-note" style={{textAlign: 'left'}}>
								{(preview.error as Error).message}{' '}
								<button type="button" className="link-btn" onClick={() => preview.refetch()}>
									Try again
								</button>
							</p>
						)}
					</div>
					{frameAction('destination')}
				</InstallFrame>
				{(hasSettings || visible('settings')) && (
					<InstallFrame className={frame('settings')} hidden={page !== 'settings'}>
						{frameHead('settings')}
						<BeforeInstall
							appId={app.id}
							appName={app.name}
							machineName={machineName}
							installSize={app.installSize}
							pending={action.isPending}
							cancelLabel="Back"
							openTerminal={openTerminal}
							target={chosen?.id}
							heading="Settings"
							hideActions
							onChoice={setChoice}
							onInstall={() => {}}
							onCancel={() => go('destination')}
						/>
						{frameAction('settings')}
					</InstallFrame>
				)}
				<InstallFrame className={frame('install')} hidden={page !== 'install'}>
					{frameHead('install')}
					<h3 style={{margin: '0 0 6px', fontSize: 18, fontWeight: 680}}>Install now</h3>
					<p className="prose" style={{margin: '0 0 16px'}}>
						{app.name} will be installed on {machineName || 'this machine'}
						{downloadKnown ? ` (${bytes(app.installSize, 0)} download)` : ''}.
					</p>
					{!hasSettings && (preview.data?.alsoInstalls?.length ?? 0) > 0 && (
						<div className="glass" style={{marginBottom: 16, borderRadius: 18, overflow: 'hidden'}}>
							<div style={{padding: '14px 16px 4px', fontSize: 13, fontWeight: 650, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: '.05em'}}>Also installs</div>
							{preview.data!.alsoInstalls!.map((dep) => (
								<div className="perm" key={dep.id}>
									<AppIcon src={dep.icon} name={dep.name} size={34} />
									<span className="main">
										<b>{dep.name}</b>
										<span>installed first</span>
									</span>
								</div>
							))}
						</div>
					)}
					{preview.isError && (
						<div className="error" role="alert">
							<Icon name="alert" size={18} />
							{(preview.error as Error).message}
						</div>
					)}
					{lanPhysical && (
					<div className="glass group" style={{marginBottom: 16, borderRadius: 18}}>
						<SwitchRow
							label="Own address on the network"
							sub={!wired ? 'A wired connection is needed.' : lanOn ? 'Gets its own address and name on your network. It can’t reach this server itself.' : 'Uses this server’s network. Cannot change this server’s name.'}
							on={lanOn}
							onChange={setLanIdentity}
							disabled={!wired || action.isPending}
						/>
						{lanOn && (
							<Field
								id="app-lan-name"
								label="Name on your network"
								hint="Other devices can open this name with .local"
								value={lanName}
								onChange={(e) => setLanName(e.target.value)}
								autoCapitalize="off"
								autoCorrect="off"
								spellCheck={false}
								disabled={action.isPending}
							/>
						)}
					</div>
					)}
					{frameAction('install')}
				</InstallFrame>
			</div>
		</Sheet>
	)
}
