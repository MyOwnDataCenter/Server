import {useId, type ReactNode} from 'react'

import {Group} from '../../ui'

export type NetworkRow = {
	id?: string
	outside: string
	inside: string
	protocol: string
	onClose: () => void
	closeDisabled?: boolean
	closeLabel: string
	closeText?: string
	openHref?: string
	pending?: boolean
	detail?: string
}

export type NetworkAdd = {
	outside: string
	inside: string
	protocol: 'tcp' | 'udp'
	onOutside: (value: string) => void
	onInside: (value: string) => void
	onProtocol: (value: 'tcp' | 'udp') => void
	onOpen: () => void
	openDisabled?: boolean
	presets?: {label: string; onPick: () => void}[]
	notice?: string
}

export function NetworkSection({
	rows = [],
	footer,
	before,
	add,
}: {
	rows?: NetworkRow[]
	footer?: string
	before?: ReactNode
	add?: NetworkAdd
}) {
	const uid = useId()
	const digits = (value: string) => value.replace(/\D/g, '').slice(0, 5)
	return (
		<div className="machine-section" style={{display: 'grid', gap: 12, minWidth: 0}}>
			{before}
			{(rows.length > 0 || add) && (
				<Group title="Open ports" footer={footer}>
					{rows.map((row, index) => (
						<div key={row.id ?? `${row.protocol}-${row.outside}-${row.inside}-${index}`} className="row static">
							<span className="main">
								<b className="mono">
									{row.outside} → {row.inside}
								</b>
								<span className="mono">
									{row.detail ? `${row.detail} · ` : ''}
									{row.protocol.toUpperCase()}
								</span>
							</span>
							{row.pending ? (
								<button type="button" className="btn small" disabled title="Applies the next time the machine starts">
									After restart
								</button>
							) : row.openHref ? (
								<a className="btn small" href={row.openHref} target="_blank" rel="noreferrer">
									Open
								</a>
							) : null}
							<button type="button" className="btn small" disabled={row.closeDisabled} aria-label={row.closeLabel} onClick={row.onClose}>
								{row.closeText ?? 'Close'}
							</button>
						</div>
					))}
					{add && (
						<div className="pf-add">
							{!!add.presets?.length && (
								<div className="pf-presets">
									{add.presets.map((preset) => (
										<button key={preset.label} type="button" className="btn small" onClick={preset.onPick}>
											{preset.label}
										</button>
									))}
								</div>
							)}
							<div className="pf-fields">
								<div className="field">
									<label htmlFor={`${uid}pf-server-port`}>Server port</label>
									<input id={`${uid}pf-server-port`} inputMode="numeric" placeholder="42222" value={add.outside} onChange={(e) => add.onOutside(digits(e.target.value))} />
								</div>
								<span className="pf-arrow" aria-hidden="true">
									→
								</span>
								<div className="field">
									<label htmlFor={`${uid}pf-inside-port`}>Inside port</label>
									<input id={`${uid}pf-inside-port`} inputMode="numeric" placeholder="80" value={add.inside} onChange={(e) => add.onInside(digits(e.target.value))} />
								</div>
								<div className="field">
									<label htmlFor={`${uid}pf-protocol`}>Type</label>
									<select id={`${uid}pf-protocol`} value={add.protocol} onChange={(e) => add.onProtocol(e.target.value === 'udp' ? 'udp' : 'tcp')}>
										<option value="tcp">TCP</option>
										<option value="udp">UDP</option>
									</select>
								</div>
							</div>
							{add.notice ? <p className="muted pf-note">{add.notice}</p> : null}
							<div className="pf-actions">
								<button type="button" className="btn small primary" disabled={add.openDisabled} onClick={add.onOpen}>
									Open
								</button>
							</div>
						</div>
					)}
				</Group>
			)}
		</div>
	)
}
