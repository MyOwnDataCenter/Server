// The holiday special theme: Christmas colours and snow, from a week before Christmas to a week after
// (Dec 18 to Jan 1, in this device's own time), for accounts that said yes. It's painted over the
// account's own theme, which isn't changed: on Jan 2 it's simply back.
import {useEffect, useState} from 'react'

/** Asked and said yes, asked and said no, or not asked yet. */
export type HolidayChoice = 'on' | 'off' | null

export const HOLIDAY_THEME = 'christmas'
/** Where it starts and ends, as shown: a week either side of Christmas Day. */
export const HOLIDAY_DATES = 'December 18 to January 1'

export function inChristmasWindow(at: Date = new Date()): boolean {
	const month = at.getMonth()
	const day = at.getDate()
	return (month === 11 && day >= 18) || (month === 0 && day <= 1)
}

export const holidayActive = (p: {holidayTheme?: HolidayChoice} | null | undefined, at: Date = new Date()) => p?.holidayTheme === 'on' && inChristmasWindow(at)

/** Whether the holiday theme shows now, looking again when the date crosses into or out of the window. */
export function useHolidayActive(p: {holidayTheme?: HolidayChoice} | null | undefined): boolean {
	const [, setTick] = useState(0)
	useEffect(() => {
		if (p?.holidayTheme !== 'on') return
		// Timers can't wait weeks, and a laptop sleeps: check every 10 minutes, and when the page comes back.
		const id = window.setInterval(() => setTick((n) => n + 1), 10 * 60_000)
		const onShow = () => document.visibilityState === 'visible' && setTick((n) => n + 1)
		document.addEventListener('visibilitychange', onShow)
		return () => {
			window.clearInterval(id)
			document.removeEventListener('visibilitychange', onShow)
		}
	}, [p?.holidayTheme])
	return holidayActive(p)
}
