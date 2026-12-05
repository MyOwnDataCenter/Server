// An app in a desktop window, or full screen on the phone (AppViewer). Kept out of Desktop.tsx so the
// phone layout can show an app without loading the desktop shell.
import {useEffect, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'
import type {UserApp} from '../api'
import {useAppTab} from '../appTab'
import {askApp, explainProbe} from '../openApp'
import {Icon} from '../icons'
import {AppIcon} from '../ui'
import {appFramePolicy} from '../appFrame'

// ---- can an app be shown inside a window? --------------------------------------------------------
export type FrameVerdict = 'window' | 'tab' | 'signin' | 'unknown'
type FrameInfo = {results: Record<string, FrameVerdict>; relay: Record<string, boolean>; sso: boolean; remote: boolean}
export function useAppFrame(ids: string[]) {
	const key = [...ids].sort().join(',')
	return useQuery({
		queryKey: ['app-frame', key],
		queryFn: () =>
			fetch(`/api/app-frame?apps=${encodeURIComponent(key)}`, {credentials: 'same-origin'})
				.then((r) => (r.ok ? r.json() : {}))
				.then((b: Partial<FrameInfo>): FrameInfo => ({results: b?.results ?? {}, relay: b?.relay ?? {}, sso: !!b?.sso, remote: !!b?.remote})),
		enabled: ids.length > 0,
		staleTime: 5 * 60 * 1000,
		refetchOnWindowFocus: true,
	})
}

type Access = 'checking' | 'ok' | 'signin' | 'not-shared' | 'unknown'
const checkAccess = (appId: string): Promise<Access> =>
	fetch(`/api/app-access?app=${encodeURIComponent(appId)}`, {credentials: 'same-origin'})
		.then((r) => (r.ok ? r.json() : {state: 'unknown'}))
		.then((b) => (['ok', 'signin', 'not-shared'].includes(b?.state) ? b.state : 'unknown'))
		.catch(() => 'unknown' as const)

// An installed app in a desktop window or the phone viewer. Not the sign-in hand-off.
function InstalledAppFrame({src, title, onLoad}: {src: string; title: string; onLoad: () => void}) {
	const {sandbox, allow} = appFramePolicy(src, location.href)
	return (
		<iframe
			className="app-frame"
			src={src}
			title={title}
			onLoad={onLoad}
			sandbox={sandbox}
			allow={allow}
			allowFullScreen
		/>
	)
}

// An app through Touch's relay: ask for its address, check it's reachable, then show it.
function RelayedFrame({app}: {app: UserApp}) {
	const [src, setSrc] = useState<string | null>(null)
	const [problem, setProblem] = useState<string | null>(null)
	const [loaded, setLoaded] = useState(false)
	const [attempt, setAttempt] = useState(0)
	const name = app.name ?? app.id
	useEffect(() => {
		let alive = true
		setProblem(null)
		setSrc(null)
		fetch(`/api/app-open?app=${encodeURIComponent(app.id)}`, {credentials: 'same-origin'})
			.then(async (r) => {
				const b = await r.json().catch(() => null)
				if (!r.ok) throw new Error(b?.error?.message ?? 'Couldn’t open the app')
				return b as {url: string; ping: string}
			})
			.then(
				(b) =>
					new Promise<string>((resolve, reject) => {
						// Is the relay reachable from this browser (firewall, tunnel routes)?
						const img = new Image()
						const t = window.setTimeout(() => reject(new Error('unreachable')), 6000)
						img.onload = () => (window.clearTimeout(t), resolve(b.url))
						img.onerror = () => (window.clearTimeout(t), reject(new Error('unreachable')))
						img.src = `${b.ping}?${Date.now()}`
					}),
			)
			.then((url) => alive && setSrc(url))
			.catch((e: Error) => alive && setProblem(e.message))
		return () => {
			alive = false
		}
	}, [app.id, attempt])
	if (problem)
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} dim />
				<b>Couldn’t reach {name}</b>
				<span>
					{problem === 'unreachable'
						? location.protocol === 'https:'
							? 'This app’s address didn’t answer. Check that your tunnel also routes the app addresses to this server.'
							: 'This server couldn’t reach this app’s window. If a firewall runs on this server, allow ports 7800 to 7899.'
						: problem}
				</span>
				<div className="app-gate-actions">
					<button className="btn primary" onClick={() => setAttempt((n) => n + 1)}>
						<Icon name="restart" size={17} />
						Try again
					</button>
				</div>
			</div>
		)
	return (
		<>
			{(!src || !loaded) && (
				<div className="frame-loading">
					<AppIcon src={app.icon} name={name} size={64} />
					<span className="spinner" />
				</div>
			)}
			{src && <InstalledAppFrame src={src} title={name} onLoad={() => setLoaded(true)} />}
		</>
	)
}

// The loading screen for an app window. If the app hasn't shown anything after a while, say so
// and offer a way forward instead of spinning forever.
function SlowLoad({app, url, onRetry}: {app: UserApp; url: string | null; onRetry?: () => void}) {
	const {openTab} = useAppTab()
	const [slow, setSlow] = useState(false)
	useEffect(() => {
		const t = window.setTimeout(() => setSlow(true), 8000)
		return () => window.clearTimeout(t)
	}, [])
	const name = app.name ?? app.id
	// Ask the server whether the app answers at all, so the message can say what's going on.
	const probe = useQuery({
		queryKey: ['apps.probe', app.id],
		queryFn: () => askApp(app),
		enabled: slow,
		staleTime: 0,
	})
	const why = !probe.data
		? null
		: explainProbe(name, probe.data)
			? explainProbe(name, probe.data)
			: probe.data.result === 'refused'
			? `${name} isn’t listening yet. It may still be starting up (some apps take several minutes the first time), or it stopped: check its logs on the app’s page.`
			: probe.data.result === 'timeout'
				? `${name} accepted the connection but hasn’t answered in 6 seconds. It’s probably still starting.`
				: probe.data.result === 'answered'
					? `${name} answered (${probe.data.status}${probe.data.location ? `, sending the browser to ${probe.data.location}` : ''}), so it’s likely your browser won’t show it in a window here. Open it in its own tab.`
					: probe.data.result === 'error'
						? `Couldn’t reach ${name}: ${probe.data.error}.`
						: null
	if (!slow)
		return (
			<div className="frame-loading">
				<AppIcon src={app.icon} name={name} size={64} />
				<span className="spinner" />
			</div>
		)
	return (
		<div className="win-empty app-gate frame-slow">
			<AppIcon src={app.icon} name={name} size={64} />
			<b>{name} is taking a while</b>
			<span>
				{why ??
					'It may still be starting (some apps need a few minutes the first time), or it may not allow being shown in a window here. You can keep waiting, try again, or open it in its own tab.'}
			</span>
			<div className="app-gate-actions">
				<button className="btn" onClick={() => (onRetry ? onRetry() : location.reload())}>
					<Icon name="restart" size={17} />
					Try again
				</button>
				{url && (
					<button className="btn primary" onClick={() => openTab(app)}>
						<Icon name="open" size={17} />
						Open in a tab
					</button>
				)}
			</div>
		</div>
	)
}

// A My Own Data Center app in a window. My Own Data Center asks each browser to sign in before it opens apps, and its
// sign-in page refuses to load inside another page, so that one step happens in a normal tab.
// The session it creates covers all of this browser's apps (30 days); the window then loads.
export function AppFrame({app, url, onClose}: {app?: UserApp; url: string | null; onClose: () => void}) {
	const {openTab: openAppTab} = useAppTab()
	const openTab = (a?: UserApp) => a && openAppTab(a)
	const [loaded, setLoaded] = useState(false)
	const [reloadKey, setReloadKey] = useState(0)
	const qc = useQueryClient()
	const [access, setAccess] = useState<Access>('checking')
	const [waiting, setWaiting] = useState(false)
	const [handover, setHandover] = useState<'trying' | 'failed'>('trying')
	// The invisible hand-over gets 12 seconds before the sign-in tab is offered instead.
	useEffect(() => {
		if (access !== 'signin' || handover !== 'trying') return
		const t = window.setTimeout(() => setHandover('failed'), 12000)
		return () => window.clearTimeout(t)
	}, [access, handover])
	// On your own network (plain http) the window simply loads the app's address: the app's
	// gateway signs this browser in by itself (a quick hand-over through My Own Data Center) and lets
	// the app be shown here. The checks below are only for remote HTTPS access.
	// The same goes for https:// straight to this server (its own address and port, not a tunnel).
	const lanHttps = location.protocol === 'https:' && location.port !== ''
	const direct = !!app && !!url && (lanHttps || (location.protocol === 'http:' && !app.requiresHttps))
	// How this app opens: through the relay (in a window, signed in by My Own Data Center) or directly.
	const frame = useAppFrame(app && !direct ? [app.id] : [])
	const relayed = !!app && !!frame.data?.relay[app.id]
	const touchSignsIn = relayed && !!frame.data?.sso
	const appId = app?.id
	useEffect(() => {
		if (!appId || direct || frame.isLoading || touchSignsIn) return
		let alive = true
		checkAccess(appId).then((s) => alive && setAccess(s))
		return () => {
			alive = false
		}
	}, [appId, direct, frame.isLoading, touchSignsIn])
	// While the sign-in tab is open: check again every couple of seconds and on returning here.
	useEffect(() => {
		if (!waiting || !appId) return
		let alive = true
		const again = () =>
			checkAccess(appId).then((s) => {
				if (!alive) return
				if (s === 'ok' || s === 'not-shared') {
					setAccess(s)
					setWaiting(false)
				}
			})
		const t = window.setInterval(again, 2000)
		window.addEventListener('focus', again)
		return () => {
			alive = false
			window.clearInterval(t)
			window.removeEventListener('focus', again)
		}
	}, [waiting, appId])

	if (!app) return <div className="win-empty">This app is no longer installed.</div>
	if (!url) return <div className="win-empty">{app.name ?? app.id} doesn’t have a web interface.</div>
	const name = app.name ?? app.id
	if (app.state && app.state !== 'ready' && app.state !== 'running')
		return (
			<div className="win-empty">
				<AppIcon src={app.icon} name={app.name} size={64} dim />
				<b>{name} isn’t running</b>
				<span>Start it from Apps, then reload this window.</span>
			</div>
		)
	if (app.requiresHttps && location.protocol !== 'https:')
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} />
				<b>{name} needs a secure connection</b>
				<span>
					It only works on an https:// page. Switch to the secure address to use it in a window, or open it in its own tab. The first time, your
					browser may warn about the certificate until you trust this server (Settings → Secure connection).
				</span>
				<div className="app-gate-actions">
					<button className="btn primary" onClick={() => location.assign(`https://${location.host}${location.pathname}${location.search}`)}>
						<Icon name="key" size={17} />
						Use the secure address
					</button>
					<button className="btn" onClick={() => openTab(app)}>
						<Icon name="open" size={17} />
						Open in a tab
					</button>
				</div>
			</div>
		)
	if (direct) {
		const src = app.viewPort && app.port ? url.replace(`:${app.port}`, `:${app.viewPort}`) : url
		return (
			<>
				{!loaded && <SlowLoad key={`slow-${reloadKey}`} app={app} url={url} onRetry={() => (setLoaded(false), setReloadKey((n) => n + 1))} />}
				<InstalledAppFrame key={`frame-${reloadKey}`} src={src} title={name} onLoad={() => setLoaded(true)} />
			</>
		)
	}
	if (frame.isLoading || (!touchSignsIn && access === 'checking'))
		return (
			<div className="frame-loading">
				<AppIcon src={app.icon} name={name} size={64} />
				<span className="spinner" />
			</div>
		)
	if (touchSignsIn) return <RelayedFrame app={app} />
	if (frame.data?.remote && !relayed)
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} />
				<b>Apps need their own addresses for remote access</b>
				<span>
					You’re using this server over HTTPS (for example through a Cloudflare tunnel), where the app’s own port can’t be reached. Set app addresses (see the README) so each app
					gets an address like {name.toLowerCase().replace(/[^a-z0-9]+/g, '')}.your-domain.
				</span>
			</div>
		)
	// Not signed in to the app gateway yet: hand this browser a session invisibly (My Own Data Center's
	// one-time ticket through the app's own port), then load the app here. Only if that fails
	// does the sign-in step fall back to a browser tab.
	if (access === 'signin' && handover !== 'failed' && !waiting)
		return (
			<div className="frame-loading">
				<AppIcon src={app.icon} name={name} size={64} />
				<span className="spinner" />
				<iframe
					title={`${name} sign-in`}
					src={`/api/app-enter?app=${encodeURIComponent(app.id)}&r=${encodeURIComponent(app.path || '/')}`}
					style={{display: 'none'}}
					onLoad={() =>
						checkAccess(app.id).then((s) => {
							if (s === 'signin') return setHandover('failed')
							qc.invalidateQueries({queryKey: ['app-frame']})
							setAccess(s)
						})
					}
				/>
			</div>
		)
	if (access === 'signin')
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} />
				<b>{waiting ? 'Waiting for you to sign in…' : `Sign in to open ${name}`}</b>
				<span>
					{waiting
						? `Sign in in the tab that opened. ${name} then loads here by itself; you can close that tab.`
						: 'This server asks each browser to sign in once before it opens your apps. Its sign-in page can’t be shown inside a window, so it opens in a new tab. Afterwards every app opens here for the next 30 days.'}
				</span>
				<div className="app-gate-actions">
					<button
						className="btn primary"
						onClick={() => {
							openTab(app)
							setWaiting(true)
						}}
					>
						<Icon name="open" size={17} />
						{waiting ? 'Open sign-in again' : 'Sign in'}
					</button>
					{waiting && (
						<button className="btn" onClick={() => checkAccess(app.id).then((s) => (s === 'signin' ? undefined : (setAccess(s), setWaiting(false))))}>
							I’ve signed in
						</button>
					)}
				</div>
			</div>
		)
	if (relayed && access === 'ok') return <RelayedFrame app={app} />
	const verdict = access === 'ok' ? frame.data?.results[app.id] : undefined
	if (verdict === 'tab')
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} />
				<b>{name} opens in a browser tab</b>
				<span>
					{name} doesn’t allow itself to be shown inside other pages (one of its own security settings), so it opens in its own tab, just like from the dashboard. From now on it goes straight there.
				</span>
				<div className="app-gate-actions">
					<button
						className="btn primary"
						onClick={() => {
							openTab(app)
							qc.invalidateQueries({queryKey: ['app-frame']})
							onClose()
						}}
					>
						<Icon name="open" size={17} />
						Open {name}
					</button>
				</div>
			</div>
		)
	if (access === 'not-shared')
		return (
			<div className="win-empty app-gate">
				<AppIcon src={app.icon} name={name} size={64} dim />
				<b>{name} isn’t shared with you</b>
				<span>Ask the server’s owner to share it with your account.</span>
			</div>
		)
	// Apps that hold their own port are shown through their view gateway (which allows the window).
	const src = app.viewPort && app.port ? url.replace(`:${app.port}`, `:${app.viewPort}`) : url
	return (
		<>
			{!loaded && <SlowLoad key={`slow-${reloadKey}`} app={app} url={url} onRetry={() => (setLoaded(false), setReloadKey((n) => n + 1))} />}
			<InstalledAppFrame key={`frame-${reloadKey}`} src={src} title={name} onLoad={() => setLoaded(true)} />
		</>
	)
}
