// "Do you want the holiday special theme?": asked once per account, after an update's What's new. Yes
// paints Christmas colours and snow over the account's own theme from Dec 18 to Jan 1 each year
// (holiday.ts); No leaves things as they are. Either answer can be changed in Settings › Appearance.
// It asks only once the server has said this account hasn't answered, so another device's answer counts.
import {useEffect, useState} from 'react'
import {useQuery} from '@tanstack/react-query'

import {HOLIDAY_DATES, inChristmasWindow} from './holiday'
import {Sheet, SheetHeader, haptic, loadPrefs, useToast, type Prefs} from './ui'

export const HOLIDAY_SWATCHES = ['#0e2219', '#e5484d', '#6fd08c', '#f4c95d', '#f6f1e6'] as const

export function HolidayPrompt({ready, prefs, setPrefs}: {ready: boolean; prefs: Prefs; setPrefs: (p: Prefs) => void}) {
	const known = prefs.holidayTheme === 'on' || prefs.holidayTheme === 'off'
	const saved = useQuery({queryKey: ['prefs.holiday'], queryFn: loadPrefs, enabled: ready && !known, staleTime: Infinity, retry: false})
	const [open, setOpen] = useState(false)
	const toast = useToast()
	const unanswered = !known && saved.isSuccess && saved.data !== null && saved.data?.prefs?.holidayTheme !== 'on' && saved.data?.prefs?.holidayTheme !== 'off'
	useEffect(() => {
		if (!ready || !unanswered) return
		const t = window.setTimeout(() => setOpen(true), 700)
		return () => window.clearTimeout(t)
	}, [ready, unanswered])
	if (!open || known) return null
	const answer = (choice: 'on' | 'off') => {
		haptic(choice === 'on' ? [10, 30, 10] : 6)
		setPrefs({...prefs, holidayTheme: choice})
		setOpen(false)
		if (choice === 'on' && !inChristmasWindow()) toast(`It starts on ${HOLIDAY_DATES.split(' to ')[0]}.`)
	}
	// Closing it without choosing asks again next time.
	return (
		<Sheet open onClose={() => setOpen(false)} label="Holiday special theme">
			<SheetHeader title="Do you want the holiday special theme?" subtitle={`Christmas colours and gentle snow, ${HOLIDAY_DATES}`} onClose={() => setOpen(false)} />
			<div className="holiday-prompt-swatches" aria-hidden="true">
				{HOLIDAY_SWATCHES.map((c) => (
					<span key={c} style={{background: c}} />
				))}
			</div>
			<p className="muted" style={{margin: '0 4px 16px', lineHeight: 1.45}}>
				From a week before Christmas to a week after, My Own Data Center turns evergreen, red and gold, with snow falling behind everything. Then it goes back to your own theme by itself. You can change this any time in Settings › Appearance.
			</p>
			<button className="btn primary block" onClick={() => answer('on')}>
				Yes, make it festive
			</button>
			<button className="btn block" style={{marginTop: 10}} onClick={() => answer('off')}>
				No thanks
			</button>
		</Sheet>
	)
}
