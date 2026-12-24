import {useState} from 'react'

import {Icon} from './icons'
import {RADIO_SELECTOR, rovingKeyDown} from './roving'
import {haptic, omarchyBackgroundUrl, useOmarchyThemes} from './ui'

export function OmarchyBackgrounds({selected, onChoose, bare = false, theme = null}: {selected: string | null | undefined; onChoose: (id: string | null) => void; bare?: boolean; theme?: string | null}) {
	const themes = useOmarchyThemes()
	const [open, setOpen] = useState<string | null>(null)
	const groups = themes.data?.groups ?? []
	const choose = (id: string | null) => {
		haptic(6)
		onChoose(id)
	}
	if (themes.isLoading) return <div className="omb-note"><span className="spinner" /> Looking for Omarchy’s backgrounds…</div>
	if (!themes.data || !groups.length)
		return <div className="omb-note">No Omarchy backgrounds found on this server. The Omarchy theme uses its colours without a picture.</div>
	const shownTheme = bare ? (theme ?? themes.data.theme ?? groups[0].theme) : (open ?? theme ?? themes.data.theme ?? groups[0].theme)
	const group = groups.find((g) => g.theme === shownTheme) ?? groups[0]
	const own = theme ? (groups.find((g) => g.theme === theme)?.items[0] ?? null) : null
	return (
		<div className="omb">
			{!bare && (
				<div className="omb-head">
					<b>Omarchy backgrounds</b>
					<select className="field" value={group.theme} onChange={(e) => setOpen(e.target.value)} aria-label="Omarchy theme">
						{groups.map((g) => (
							<option key={g.theme} value={g.theme}>
								{g.label}
								{g.theme === themes.data!.theme ? ' (current)' : ''}
							</option>
						))}
					</select>
				</div>
			)}
			<div className="omb-grid" role="radiogroup" aria-label="Background" onKeyDown={(e) => rovingKeyDown(e, RADIO_SELECTOR)}>
				<button role="radio" aria-checked={selected === null} tabIndex={selected === null || !group.items.some((x) => x.id === selected) ? 0 : -1} className={`omb-tile${selected === null ? ' on' : ''}`} onClick={() => choose(null)} title={theme ? 'The theme’s own background' : 'Follows the Omarchy desktop'}>
					<img src={theme && own ? omarchyBackgroundUrl(own.id) : omarchyBackgroundUrl(null, themes.data.current)} alt="" loading="lazy" decoding="async" />
					<span className="omb-label">
						<Icon name="sparkle" size={13} /> {theme ? 'Theme’s own' : 'Same as desktop'}
					</span>
				</button>
				{group.items.map((it) => {
					const on = selected === it.id
					return (
						<button key={it.id} role="radio" aria-checked={on} tabIndex={on ? 0 : -1} className={`omb-tile${on ? ' on' : ''}`} onClick={() => choose(it.id)} title={it.name}>
							<img src={omarchyBackgroundUrl(it.id)} alt={it.name} loading="lazy" decoding="async" />
						</button>
					)
				})}
			</div>
		</div>
	)
}
