import {useEffect, useMemo, useRef, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from './api'
import {plural} from './plural'
import {Icon} from './icons'
import {isMoreThemeBusy, runThemeAction, shouldPollThemes} from './omarchyThemesLogic'
import {themeAction} from './theme/themeAction'
import {RADIO_SELECTOR, rovingKeyDown} from './roving'
import {haptic, Segmented, useConfirm, useToast} from './ui'
import type {OmarchySync} from './omarchyAppTheme'

type Job = {state: 'installing' | 'switching' | 'removing' | 'error'; error?: string}
type Colors = {background?: string | null; foreground?: string | null; accent?: string | null; dots?: string[]} | null
type Installed = {slug: string; name: string; user: boolean; current: boolean; colors: Colors; preview: boolean; job?: Job}
type More = {slug: string; name: string; url: string; preview: string | null; job?: Job}
type Community = More & {author: string; license?: string; about?: string; colors: Colors}
type Themes = {available: boolean; current: string | null; installed: Installed[]; more: More[]; community?: Community[]; submit?: string; source: string}

export function OmarchySyncSwitch({value, onChange}: {value: OmarchySync; onChange: (v: OmarchySync) => void}) {
	return (
		<>
			<Segmented
				label="Omarchy theme"
				value={value}
				onChange={(v) => (haptic(6), onChange(v))}
				options={[
					{id: 'desktop', label: 'Sync with desktop'},
					{id: 'standalone', label: 'Standalone'},
				]}
			/>
			<p className="footer-note pz-note">
				{value === 'desktop'
					? 'The app uses the Omarchy theme the desktop has on. Choosing a theme here switches the desktop too.'
					: 'The app keeps its own Omarchy theme, just for you. Choosing one changes only the app, and the desktop keeps its own.'}
			</p>
		</>
	)
}

export function OmarchyThemes({owner, onSwitched, standalone}: {owner: boolean; onSwitched?: () => void; standalone?: {slug: string | null; onPick: (slug: string) => void} | null}) {
	const qc = useQueryClient()
	const toast = useToast()
	const confirm = useConfirm()
	const [search, setSearch] = useState('')
	const [pending, setPending] = useState<string | null>(null)
	const themes = useQuery({
		queryKey: ['omarchy.themes'],
		queryFn: () => query<Themes>('omarchy.themes'),
		refetchInterval: (q) => (shouldPollThemes(pending, q.state.data) ? 1500 : false),
	})
	const data = themes.data
	const lastCurrent = useRef<string | null | undefined>(undefined)
	useEffect(() => {
		if (!data) return
		if (lastCurrent.current !== undefined && lastCurrent.current !== data.current) {
			qc.invalidateQueries({queryKey: ['omarchy-themes']})
			setPending(null)
			if (!standalone) toast(`Desktop theme: ${data.installed.find((t) => t.current)?.name ?? data.current}`)
		}
		lastCurrent.current = data.current
		for (const t of [...data.installed, ...data.more, ...(data.community ?? [])]) if (t.job?.state === 'error' && pending === t.slug) (setPending(null), toast(t.job.error ?? 'That didn’t work', true))
	}, [data])

	const act = (path: string, slug: string, done?: string) => {
		haptic(8)
		return runThemeAction({
			path,
			slug,
			done,
			mutate,
			invalidate: () => qc.invalidateQueries({queryKey: ['omarchy.themes']}),
			setPending,
			toast,
		})
	}
	const more = useMemo(() => {
		const q = search.trim().toLowerCase()
		return (data?.more ?? []).filter((t) => !q || t.name.toLowerCase().includes(q))
	}, [data, search])
	const community = data?.community ?? []

	if (themes.isLoading) return <div className="omb-note"><span className="spinner" /> Loading Omarchy’s themes…</div>
	if (themes.error) return <div className="error" role="alert"><Icon name="alert" size={18} />{(themes.error as Error).message}</div>
	if (!data?.installed.length) return <div className="omb-note">No Omarchy themes found on this server.</div>

	return (
		<div className="omt">
			{!data.available && !standalone && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					Omarchy’s theme commands weren’t found, so themes can be shown but not switched here.
				</div>
			)}
			{!owner && !standalone && <p className="footer-note" style={{textAlign: 'left'}}>Only the server’s owner can change the desktop’s theme. Choose Standalone above to give the app a theme of its own.</p>}
			<div className="omt-grid" role="radiogroup" aria-label="Omarchy themes" onKeyDown={(e) => rovingKeyDown(e, RADIO_SELECTOR)}>
				{data.installed.map((t) => {
					const on = standalone ? t.slug === (standalone.slug ?? data.current) : t.current
					const busy = (t.job && t.job.state !== 'error') || (!standalone && pending === t.slug && !t.current)
					return (
						<div key={t.slug} className={`omt-card${on ? ' on' : ''}`} style={{background: t.colors?.background ?? undefined, color: t.colors?.foreground ?? undefined}}>
							<button
								role="radio"
								aria-checked={on}
								className="omt-pick"
								disabled={standalone ? on || !!busy : !owner || !data.available || t.current || !!busy}
								onClick={() => {
									if (standalone) {
										haptic(8)
										standalone.onPick(t.slug)
										toast(`App theme: ${t.name}`)
										return
									}
									onSwitched?.()
									const call = themeAction({kind: 'server', slug: t.slug})
									if ('path' in call) act(call.path, t.slug)
								}}
							>
								{t.preview ? <img src={`/api/omarchy/preview/${t.slug}`} alt="" loading="lazy" decoding="async" /> : <span className="omt-noimg" />}
								<span className="omt-name">
									{t.name}
									{on && <Icon name="check" size={14} stroke={3} />}
									{standalone && t.current && <span className="omt-desk">Desktop</span>}
								</span>
								<span className="omt-dots">
									{(t.colors?.dots ?? []).map((d, i) => (
										<i key={i} style={{background: d}} />
									))}
								</span>
								{busy && <span className="omt-busy"><span className="spinner" /></span>}
							</button>
							{t.user && owner && !t.current && (
								<button
									className="omt-remove"
									aria-label={`Remove ${t.name}`}
									onClick={async () => {
										if (await confirm({title: `Remove ${t.name}?`, body: 'It’s deleted from this server’s Omarchy themes. You can get it again later.', confirm: 'Remove', danger: true, icon: 'trash'}))
											act('omarchy.removeTheme', t.slug, `${t.name} removed`)
									}}
								>
									<Icon name="trash" size={14} />
								</button>
							)}
						</div>
					)
				})}
			</div>

			{owner && data.available && (
				<>
					<div className="section-head" style={{margin: '22px 0 8px'}}>
						<h2>From the community</h2>
					</div>
					<p className="footer-note" style={{textAlign: 'left', margin: '0 2px 10px'}}>
						Themes made by people who use My Own Data Center. Each one was checked by hand, and you get exactly the version that was checked.
					</p>
					{community.length ? (
						<div className="omt-grid">
							{community.map((t) => {
								const busy = isMoreThemeBusy(t, pending)
								return (
									<div key={t.slug} className="omt-card more" style={{background: t.colors?.background ?? undefined, color: t.colors?.foreground ?? undefined}}>
										<button className="omt-pick" disabled={!!busy} title={t.about} aria-label={`Get ${t.name} by ${t.author}`} onClick={() => act('omarchy.installTheme', t.slug, `Getting ${t.name}…`)}>
											{t.preview ? <img src={t.preview} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={(e) => ((e.target as HTMLImageElement).style.visibility = 'hidden')} /> : <span className="omt-noimg" />}
											<span className="omt-name">{t.name}</span>
											<span className="omt-by">by {t.author}</span>
											<span className="omt-dots">
												{(t.colors?.dots ?? []).map((d, i) => (
													<i key={i} style={{background: d}} />
												))}
											</span>
											<span className="omt-get">{busy ? <span className="spinner" /> : <><Icon name="download" size={14} /> Get</>}</span>
										</button>
									</div>
								)
							})}
						</div>
					) : (
						<p className="footer-note" style={{textAlign: 'left', margin: '0 2px 10px'}}>You have every community theme.</p>
					)}
					{data.submit ? (
						<a className="omt-submit" href={data.submit} target="_blank" rel="noopener noreferrer">
							<Icon name="upload" size={16} /> Made a theme? Send it in
						</a>
					) : null}
					<div className="section-head" style={{margin: '22px 0 8px'}}>
						<h2>Get more themes</h2>
					</div>
					<p className="footer-note" style={{textAlign: 'left', margin: '0 2px 10px'}}>
						Community themes from the Omarchy manual. Getting one downloads it to this server and switches the desktop to it{standalone ? '; the app keeps its own theme until you choose it above.' : '.'}
					</p>
					<input className="omt-search" type="search" placeholder={`Search ${plural(data.more.length, 'theme')}`} value={search} onChange={(e) => setSearch(e.target.value)} />
					<div className="omt-grid">
						{more.map((t) => {
							const busy = isMoreThemeBusy(t, pending)
							return (
								<div key={t.slug} className="omt-card more">
									<button className="omt-pick" disabled={!!busy} onClick={() => act('omarchy.installTheme', t.slug, `Getting ${t.name}…`)}>
										{t.preview ? <img src={t.preview} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={(e) => ((e.target as HTMLImageElement).style.visibility = 'hidden')} /> : <span className="omt-noimg" />}
										<span className="omt-name">{t.name}</span>
										<span className="omt-get">{busy ? <span className="spinner" /> : <><Icon name="download" size={14} /> Get</>}</span>
									</button>
								</div>
							)
						})}
					</div>
				</>
			)}
		</div>
	)
}
