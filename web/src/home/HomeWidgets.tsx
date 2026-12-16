// Home widgets: weather, notes, clocks and links. Each account keeps its own list, in its saved
// settings, so every phone and desktop signed in to it shows the same widgets.
import {useEffect, useMemo, useState, type CSSProperties, type ReactNode} from 'react'
import {useQuery} from '@tanstack/react-query'

import {LINKS_MAX, MAX_WIDGETS, NOTE_MAX, ZONES_MAX, weatherWords, type Forecast, type HomeWidget, type WeatherPlace, type WidgetType} from '../../../omarchyd/homeWidgets.mjs'
import {useStatView} from '../fleet/StatRegion'
import {Icon, type IconName} from '../icons'
import {Segmented, Sheet, SheetHeader, Switch, haptic} from '../ui'
import {RadarSheet} from './RadarSheet'
import {degrees, widgetSummary, zoneCity} from './widgetText'

export const WIDGET_KINDS: {type: WidgetType; name: string; icon: IconName; blurb: string}[] = [
	{type: 'weather', name: 'Weather', icon: 'sun', blurb: 'Now, today’s high and low, and the next days'},
	{type: 'notes', name: 'Notes', icon: 'notes', blurb: 'A note to keep in sight'},
	{type: 'clock', name: 'Clock', icon: 'clock', blurb: 'The time here and in other places'},
	{type: 'links', name: 'Links', icon: 'url', blurb: 'Sites you open often'},
]
const kindOf = (type: WidgetType) => WIDGET_KINDS.find((k) => k.type === type)!

export const newWidgetId = () => Math.random().toString(36).slice(2, 12).replace(/[^a-z0-9]/g, '') || 'w'

const windText = (kmh: number | null, unit: 'c' | 'f') => (kmh == null ? null : unit === 'f' ? `${Math.round(kmh / 1.609)} mph` : `${Math.round(kmh)} km/h`)
const weekday = (date: string) => {
	const d = new Date(`${date}T12:00:00`)
	return Number.isNaN(d.getTime()) ? date : d.toLocaleDateString(undefined, {weekday: 'short'})
}

function useForecast(place: WeatherPlace | undefined) {
	return useQuery({
		queryKey: ['weather', place?.lat, place?.lon],
		enabled: !!place,
		staleTime: 10 * 60_000,
		refetchInterval: 15 * 60_000,
		retry: 1,
		queryFn: async ({signal}) => {
			const r = await fetch(`/api/weather?lat=${place!.lat}&lon=${place!.lon}`, {credentials: 'same-origin', signal})
			const body = (await r.json().catch(() => null)) as {forecast?: Forecast; error?: {message?: string}} | null
			if (!r.ok || !body?.forecast) throw new Error(body?.error?.message ?? 'Couldn’t get the weather.')
			return body.forecast
		},
	})
}

// ---- The cards ----

function Card({w, onOpen, children, label}: {w: HomeWidget; onOpen?: () => void; children: ReactNode; label: string}) {
	const cls = `glass hw-card hw-${w.type}${w.wide ? ' is-wide' : ''}`
	if (!onOpen) return <div className={cls}>{children}</div>
	return (
		<button type="button" className={cls} aria-label={label} onClick={() => (haptic(6), onOpen())}>
			{children}
		</button>
	)
}

function WeatherCard({w, onEdit}: {w: Extract<HomeWidget, {type: 'weather'}>; onEdit: () => void}) {
	const {tempUnit} = useStatView()
	const forecast = useForecast(w.place)
	const [radar, setRadar] = useState(false)
	if (!w.place) {
		return (
			<Card w={w} onOpen={onEdit} label="Choose a place for the weather">
				<span className="hw-head">
					<Icon name="sun" size={16} /> Weather
				</span>
				<span className="hw-empty">Choose a place</span>
			</Card>
		)
	}
	const f = forecast.data
	const now = weatherWords(f?.code, f?.day ?? true)
	const today = f?.days[0]
	const town = w.place.name.split(',')[0]
	return (
		<>
			<RadarSheet place={w.place} open={radar} onClose={() => setRadar(false)} />
			<Card w={w} onOpen={() => setRadar(true)} label={`Weather in ${w.place.name}. Open the rain radar`}>
				<span className="hw-head">
					<Icon name="map-pin" size={14} /> <span className="hw-ellipsis">{town}</span>
				</span>
				{forecast.isError && !f ? (
					<span className="hw-empty">{(forecast.error as Error).message}</span>
				) : !f ? (
					<span className="hw-empty">Loading…</span>
				) : (
					<>
						<span className="hw-weather-now">
							<Icon name={now.icon} size={30} />
							<b className="hw-temp">{degrees(f.temp, tempUnit)}</b>
						</span>
						<span className="hw-line">{now.text}</span>
						<span className="hw-sub">
							{today ? `H ${degrees(today.high, tempUnit)} · L ${degrees(today.low, tempUnit)}` : null}
							{w.wide && f.feels != null ? ` · Feels ${degrees(f.feels, tempUnit)}` : null}
							{w.wide && f.wind != null ? ` · ${windText(f.wind, tempUnit)}` : null}
						</span>
						{w.wide && f.days.length > 1 ? (
							<span className="hw-days">
								{f.days.slice(1, 5).map((d) => (
									<span key={d.date} className="hw-day">
										<span>{weekday(d.date)}</span>
										<Icon name={weatherWords(d.code).icon} size={18} />
										<span>
											{degrees(d.high, tempUnit)} <span className="hw-dim">{degrees(d.low, tempUnit)}</span>
										</span>
									</span>
								))}
							</span>
						) : null}
					</>
				)}
			</Card>
		</>
	)
}

function NotesCard({w, onEdit}: {w: Extract<HomeWidget, {type: 'notes'}>; onEdit: () => void}) {
	return (
		<Card w={w} onOpen={onEdit} label={`Note${w.title ? `: ${w.title}` : ''}. Tap to edit.`}>
			<span className="hw-head">
				<Icon name="notes" size={14} /> <span className="hw-ellipsis">{w.title || 'Note'}</span>
			</span>
			{w.text ? <span className="hw-note">{w.text}</span> : <span className="hw-empty">Tap to write</span>}
		</Card>
	)
}

function useMinute() {
	const [now, setNow] = useState(() => new Date())
	useEffect(() => {
		const tick = () => setNow(new Date())
		const timer = window.setInterval(tick, 15_000)
		const onShow = () => document.visibilityState === 'visible' && tick()
		document.addEventListener('visibilitychange', onShow)
		return () => (window.clearInterval(timer), document.removeEventListener('visibilitychange', onShow))
	}, [])
	return now
}

function timeIn(now: Date, zone?: string) {
	try {
		return now.toLocaleTimeString(undefined, {hour: 'numeric', minute: '2-digit', ...(zone ? {timeZone: zone} : {})})
	} catch {
		return '–'
	}
}

function ClockCard({w}: {w: Extract<HomeWidget, {type: 'clock'}>}) {
	const now = useMinute()
	const zones = w.zones ?? []
	return (
		<Card w={w} label="Clock">
			<span className="hw-head">
				<Icon name="clock" size={14} /> {now.toLocaleDateString(undefined, {weekday: 'long', month: 'short', day: 'numeric'})}
			</span>
			<b className="hw-temp hw-time">{timeIn(now)}</b>
			{zones.length ? (
				<span className="hw-zones">
					{zones.map((z) => (
						<span key={z.zone + (z.label ?? '')} className="hw-zone">
							<span className="hw-ellipsis">{z.label || zoneCity(z.zone)}</span>
							<b>{timeIn(now, z.zone)}</b>
						</span>
					))}
				</span>
			) : null}
		</Card>
	)
}

function LinksCard({w, onEdit}: {w: Extract<HomeWidget, {type: 'links'}>; onEdit: () => void}) {
	const links = w.links ?? []
	if (!links.length) {
		return (
			<Card w={w} onOpen={onEdit} label="Add links">
				<span className="hw-head">
					<Icon name="url" size={14} /> {w.title || 'Links'}
				</span>
				<span className="hw-empty">Add links</span>
			</Card>
		)
	}
	return (
		<Card w={w} label={w.title || 'Links'}>
			<span className="hw-head">
				<Icon name="url" size={14} /> <span className="hw-ellipsis">{w.title || 'Links'}</span>
			</span>
			<span className="hw-links">
				{links.map((l, i) => (
					<a key={i} className="hw-link" href={l.url} target="_blank" rel="noopener noreferrer">
						<Icon name="open" size={14} />
						<span className="hw-ellipsis">{l.label || hostOf(l.url)}</span>
					</a>
				))}
			</span>
		</Card>
	)
}

const hostOf = (url: string) => {
	try {
		return new URL(url).host
	} catch {
		return url
	}
}

/** Home's Widgets section: the account's widgets, or nothing when it has none. */
export function WidgetsSection() {
	const {homeWidgets} = useStatView()
	const [editor, setEditor] = useState<{id?: string} | null>(null)
	if (!homeWidgets.length) return null
	return (
		<section aria-label="Widgets">
			<div className="section-head">
				<h2>Widgets</h2>
				<button type="button" className="hw-edit" onClick={() => (haptic(6), setEditor({}))}>
					Edit
				</button>
			</div>
			<div className="hw-grid">
				{homeWidgets.map((w) => {
					const edit = () => setEditor({id: w.id})
					if (w.type === 'weather') return <WeatherCard key={w.id} w={w} onEdit={edit} />
					if (w.type === 'notes') return <NotesCard key={w.id} w={w} onEdit={edit} />
					if (w.type === 'clock') return <ClockCard key={w.id} w={w} />
					return <LinksCard key={w.id} w={w} onEdit={edit} />
				})}
			</div>
			{editor ? <WidgetsEditor startAt={editor.id} onClose={() => setEditor(null)} /> : null}
		</section>
	)
}

// ---- Editing ----

/** Add, order, remove and set up widgets. `startAt` opens one widget's settings first. */
export function WidgetsEditor({startAt, onClose}: {startAt?: string; onClose: () => void}) {
	const {homeWidgets, setHomeWidgets} = useStatView()
	const [editing, setEditing] = useState<HomeWidget | null>(() => homeWidgets.find((w) => w.id === startAt) ?? null)
	const [isNew, setIsNew] = useState(false)
	const full = homeWidgets.length >= MAX_WIDGETS
	const move = (id: string, by: -1 | 1) =>
		setHomeWidgets((list) => {
			const i = list.findIndex((w) => w.id === id)
			const j = i + by
			if (i < 0 || j < 0 || j >= list.length) return list
			const next = [...list]
			;[next[i], next[j]] = [next[j], next[i]]
			return next
		})
	const remove = (id: string) => setHomeWidgets((list) => list.filter((w) => w.id !== id))
	const save = (w: HomeWidget) => {
		setHomeWidgets((list) => (list.some((x) => x.id === w.id) ? list.map((x) => (x.id === w.id ? w : x)) : [...list, w].slice(0, MAX_WIDGETS)))
		setEditing(null)
		setIsNew(false)
		if (startAt) onClose()
	}
	const add = (type: WidgetType) => {
		haptic(6)
		setIsNew(true)
		setEditing({id: newWidgetId(), type} as HomeWidget)
	}
	if (editing) {
		return (
			<Sheet open onClose={onClose} label={`${kindOf(editing.type).name} widget`} tall>
				<SheetHeader title={isNew ? `New ${kindOf(editing.type).name} widget` : `${kindOf(editing.type).name} widget`} onClose={onClose} />
				<WidgetSettings
					key={editing.id}
					widget={editing}
					onCancel={() => (startAt ? onClose() : (setEditing(null), setIsNew(false)))}
					onSave={save}
					onRemove={isNew ? undefined : () => (remove(editing.id), startAt ? onClose() : setEditing(null))}
				/>
			</Sheet>
		)
	}
	return (
		<Sheet open onClose={onClose} label="Widgets" tall>
			<SheetHeader title="Widgets" subtitle="Yours alone, on every screen you sign in on." onClose={onClose} />
			{homeWidgets.length ? (
				<div className="glass group" style={{'--inset': '58px'} as CSSProperties}>
					{homeWidgets.map((w, i) => {
						const k = kindOf(w.type)
						return (
							<div className="row static" key={w.id}>
								<span className="row-ico">
									<Icon name={k.icon} size={18} />
								</span>
								<button type="button" className="main hw-row-main" onClick={() => setEditing(w)}>
									<b>{k.name}</b>
									<span>{widgetSummary(w)}</span>
								</button>
								<button type="button" className="icon-btn" aria-label={`Move ${k.name} up`} disabled={i === 0} onClick={() => move(w.id, -1)}>
									<Icon name="chevron-up" size={18} />
								</button>
								<button type="button" className="icon-btn" aria-label={`Move ${k.name} down`} disabled={i === homeWidgets.length - 1} onClick={() => move(w.id, 1)}>
									<Icon name="chevron-down" size={18} />
								</button>
							</div>
						)
					})}
				</div>
			) : null}
			<p className="dash-kicker">Add a widget</p>
			<div className="glass group" style={{'--inset': '58px'} as CSSProperties}>
				{WIDGET_KINDS.map((k) => (
					<button key={k.type} type="button" className="row" disabled={full} onClick={() => add(k.type)}>
						<span className="row-ico">
							<Icon name={k.icon} size={18} />
						</span>
						<span className="main">
							<b>{k.name}</b>
							<span>{k.blurb}</span>
						</span>
						<Icon name="plus" size={18} className="chev" />
					</button>
				))}
			</div>
			{full ? <p className="footer-note">That’s the most widgets Home can hold ({MAX_WIDGETS}).</p> : null}
		</Sheet>
	)
}

function WidgetSettings({widget, onSave, onCancel, onRemove}: {widget: HomeWidget; onSave: (w: HomeWidget) => void; onCancel: () => void; onRemove?: () => void}) {
	const [draft, setDraft] = useState<HomeWidget>(widget)
	const set = (patch: Partial<HomeWidget>) => setDraft((d) => ({...d, ...patch}) as HomeWidget)
	const ready = draft.type !== 'weather' || !!draft.place
	return (
		<div className="hw-settings">
			{draft.type === 'weather' ? <WeatherSettings place={draft.place} onPlace={(place) => set({place})} /> : null}
			{draft.type === 'notes' ? (
				<>
					<div className="field">
						<label htmlFor="hw-note-title">Title</label>
						<input id="hw-note-title" value={draft.title ?? ''} maxLength={60} placeholder="Note" onChange={(e) => set({title: e.target.value})} />
					</div>
					<div className="field">
						<label htmlFor="hw-note-text">Note</label>
						<textarea id="hw-note-text" rows={8} value={draft.text ?? ''} maxLength={NOTE_MAX} onChange={(e) => set({text: e.target.value})} />
					</div>
				</>
			) : null}
			{draft.type === 'clock' ? <ClockSettings zones={draft.zones ?? []} onZones={(zones) => set({zones})} /> : null}
			{draft.type === 'links' ? (
				<>
					<div className="field">
						<label htmlFor="hw-links-title">Title</label>
						<input id="hw-links-title" value={draft.title ?? ''} maxLength={60} placeholder="Links" onChange={(e) => set({title: e.target.value})} />
					</div>
					<LinkSettings links={draft.links ?? []} onLinks={(links) => set({links})} />
				</>
			) : null}
			<div className="glass group">
				<div className="row static">
					<span className="main">
						<b>Full width</b>
						<span>{draft.type === 'weather' ? 'Adds the next days, wind and feels-like.' : 'Takes a whole row on Home.'}</span>
					</span>
					<Switch on={!!draft.wide} label="Full width" onChange={(on) => setDraft((d) => {
						const next = {...d} as HomeWidget
						if (on) next.wide = true
						else delete next.wide
						return next
					})} />
				</div>
			</div>
			<div className="look-row look-actions">
				{onRemove ? (
					<button type="button" className="btn danger small" onClick={onRemove}>
						<Icon name="trash" size={16} /> Remove
					</button>
				) : (
					<span />
				)}
				<span className="look-row">
					<button type="button" className="btn small" onClick={onCancel}>
						Cancel
					</button>
					<button type="button" className="btn primary small" disabled={!ready} onClick={() => onSave(tidy(draft))}>
						Save
					</button>
				</span>
			</div>
		</div>
	)
}

/** Drop empty fields, so the saved widget holds only what was filled in. */
function tidy(w: HomeWidget): HomeWidget {
	const out = {...w} as Record<string, unknown>
	for (const k of ['title', 'text'] as const) {
		const v = typeof out[k] === 'string' ? (out[k] as string) : ''
		if (!v.trim()) delete out[k]
		else out[k] = k === 'title' ? v.trim() : v
	}
	if (Array.isArray(out.links)) {
		const links = (out.links as {label?: string; url: string}[]).filter((l) => l.url).map((l) => (l.label?.trim() ? {label: l.label.trim(), url: l.url} : {url: l.url}))
		if (links.length) out.links = links
		else delete out.links
	}
	if (Array.isArray(out.zones)) {
		const zones = (out.zones as {zone: string; label?: string}[]).filter((z) => z.zone).map((z) => (z.label?.trim() ? {zone: z.zone, label: z.label.trim()} : {zone: z.zone}))
		if (zones.length) out.zones = zones
		else delete out.zones
	}
	return out as HomeWidget
}

function WeatherSettings({place, onPlace}: {place?: WeatherPlace; onPlace: (p: WeatherPlace) => void}) {
	const [typed, setTyped] = useState('')
	const [q, setQ] = useState('')
	useEffect(() => {
		const t = window.setTimeout(() => setQ(typed.trim()), 400)
		return () => window.clearTimeout(t)
	}, [typed])
	const found = useQuery({
		queryKey: ['weather-places', q],
		enabled: q.length >= 2,
		staleTime: 60 * 60_000,
		retry: false,
		queryFn: async ({signal}) => {
			const r = await fetch(`/api/weather/places?q=${encodeURIComponent(q)}`, {credentials: 'same-origin', signal})
			const body = (await r.json().catch(() => null)) as {places?: WeatherPlace[]; error?: {message?: string}} | null
			if (!r.ok) throw new Error(body?.error?.message ?? 'Couldn’t search for places.')
			return body?.places ?? []
		},
	})
	return (
		<>
			{place ? (
				<div className="glass group">
					<div className="row static">
						<span className="row-ico">
							<Icon name="map-pin" size={18} />
						</span>
						<span className="main">
							<b>{place.name.split(',')[0]}</b>
							<span>{place.name.split(',').slice(1).join(',').trim() || `${place.lat}, ${place.lon}`}</span>
						</span>
					</div>
				</div>
			) : null}
			<div className="field">
				<label htmlFor="hw-place">{place ? 'Change the place' : 'Place'}</label>
				<input id="hw-place" type="search" value={typed} maxLength={80} placeholder="A town or city" autoComplete="off" onChange={(e) => setTyped(e.target.value)} />
			</div>
			{q.length >= 2 ? (
				<div className="glass group">
					{found.isError ? (
						<div className="row static">
							<span className="main">
								<span>{(found.error as Error).message}</span>
							</span>
						</div>
					) : found.isLoading ? (
						<div className="row static">
							<span className="main">
								<span>Searching…</span>
							</span>
						</div>
					) : found.data?.length ? (
						found.data.map((p) => (
							<button key={`${p.lat},${p.lon}`} type="button" className="row" onClick={() => (haptic(6), onPlace(p), setTyped(''), setQ(''))}>
								<span className="main">
									<b>{p.name.split(',')[0]}</b>
									<span>{p.name.split(',').slice(1).join(',').trim()}</span>
								</span>
							</button>
						))
					) : (
						<div className="row static">
							<span className="main">
								<span>No places by that name.</span>
							</span>
						</div>
					)}
				</div>
			) : null}
			<TemperatureUnit />
			<p className="footer-note" style={{margin: 0}}>
				This server asks Open-Meteo for the weather at this place. Your browser doesn’t contact anyone else.
			</p>
		</>
	)
}

/** °C or °F for this account: the weather, and every temperature in the app. */
export function TemperatureUnit() {
	const {tempUnit, setTempUnit} = useStatView()
	return (
		<div className="field">
			<label id="hw-temp-unit">Temperature</label>
			<Segmented
				label="Temperature unit"
				value={tempUnit}
				options={[
					{id: 'c', label: '°C'},
					{id: 'f', label: '°F'},
				]}
				onChange={setTempUnit}
			/>
		</div>
	)
}

function ClockSettings({zones, onZones}: {zones: {zone: string; label?: string}[]; onZones: (z: {zone: string; label?: string}[]) => void}) {
	const all = useMemo(() => {
		try {
			return (Intl as unknown as {supportedValuesOf?: (k: string) => string[]}).supportedValuesOf?.('timeZone') ?? []
		} catch {
			return []
		}
	}, [])
	const [zone, setZone] = useState('')
	const valid = (z: string) => {
		try {
			new Intl.DateTimeFormat(undefined, {timeZone: z})
			return /^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(z)
		} catch {
			return false
		}
	}
	return (
		<>
			<p className="footer-note" style={{margin: 0}}>
				The big clock is this device’s own time. Add up to {ZONES_MAX} other places.
			</p>
			{zones.length ? (
				<div className="glass group">
					{zones.map((z, i) => (
						<div className="row static" key={i}>
							<span className="main">
								<input className="hw-inline" aria-label={`Name for ${z.zone}`} value={z.label ?? ''} maxLength={30} placeholder={zoneCity(z.zone)} onChange={(e) => onZones(zones.map((x, j) => (j === i ? {...x, label: e.target.value} : x)))} />
								<span>{z.zone}</span>
							</span>
							<button type="button" className="icon-btn" aria-label={`Remove ${z.label || zoneCity(z.zone)}`} onClick={() => onZones(zones.filter((_, j) => j !== i))}>
								<Icon name="trash" size={16} />
							</button>
						</div>
					))}
				</div>
			) : null}
			{zones.length < ZONES_MAX ? (
				<div className="look-row">
					<input className="hw-inline hw-grow" list="hw-zones" value={zone} placeholder="Time zone, like Europe/London" aria-label="Time zone" onChange={(e) => setZone(e.target.value)} />
					<datalist id="hw-zones">
						{all.map((z) => (
							<option key={z} value={z} />
						))}
					</datalist>
					<button type="button" className="btn small" disabled={!valid(zone.trim())} onClick={() => (onZones([...zones, {zone: zone.trim()}]), setZone(''))}>
						<Icon name="plus" size={16} /> Add
					</button>
				</div>
			) : null}
		</>
	)
}

function LinkSettings({links, onLinks}: {links: {label?: string; url: string}[]; onLinks: (l: {label?: string; url: string}[]) => void}) {
	const [url, setUrl] = useState('')
	const [label, setLabel] = useState('')
	const full = (() => {
		const t = url.trim()
		if (!t) return null
		try {
			const u = new URL(/^[a-z][a-z0-9+.-]*:/i.test(t) ? t : `https://${t}`)
			return u.protocol === 'https:' || u.protocol === 'http:' ? u.href : null
		} catch {
			return null
		}
	})()
	return (
		<>
			{links.length ? (
				<div className="glass group">
					{links.map((l, i) => (
						<div className="row static" key={i}>
							<span className="main">
								<b>{l.label || hostOf(l.url)}</b>
								<span className="hw-ellipsis">{l.url}</span>
							</span>
							<button type="button" className="icon-btn" aria-label={`Remove ${l.label || hostOf(l.url)}`} onClick={() => onLinks(links.filter((_, j) => j !== i))}>
								<Icon name="trash" size={16} />
							</button>
						</div>
					))}
				</div>
			) : null}
			{links.length < LINKS_MAX ? (
				<div className="hw-add-link">
					<input className="hw-inline" value={url} placeholder="Address, like plex.lan" aria-label="Address" inputMode="url" autoCapitalize="off" onChange={(e) => setUrl(e.target.value)} />
					<input className="hw-inline" value={label} maxLength={40} placeholder="Name (optional)" aria-label="Name" onChange={(e) => setLabel(e.target.value)} />
					<button type="button" className="btn small" disabled={!full} onClick={() => (onLinks([...links, label.trim() ? {label: label.trim(), url: full!} : {url: full!}]), setUrl(''), setLabel(''))}>
						<Icon name="plus" size={16} /> Add link
					</button>
				</div>
			) : null}
		</>
	)
}
