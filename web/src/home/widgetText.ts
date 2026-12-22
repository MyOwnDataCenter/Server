import type {HomeWidget} from '../../../omarchyd/homeWidgets.mjs'

export function widgetSummary(w: HomeWidget): string {
	if (w.type === 'weather') return w.place?.name ?? 'No place chosen'
	if (w.type === 'notes') return w.title || (w.text ? w.text.split('\n')[0].slice(0, 60) : 'Empty note')
	if (w.type === 'clock') return ['Here', ...(w.zones ?? []).map((z) => z.label || zoneCity(z.zone))].join(', ')
	const n = w.links?.length ?? 0
	return w.title || (n ? `${n} link${n === 1 ? '' : 's'}` : 'No links yet')
}

export const zoneCity = (zone: string) => zone.split('/').pop()!.replace(/_/g, ' ')

export const toUnit = (c: number | null | undefined, unit: 'c' | 'f') => (c == null ? null : Math.round(unit === 'f' ? (c * 9) / 5 + 32 : c))
export const degrees = (c: number | null | undefined, unit: 'c' | 'f') => {
	const v = toUnit(c, unit)
	return v == null ? '–' : `${v}°`
}
