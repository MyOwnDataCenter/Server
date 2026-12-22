import {Icon} from '../icons'
import {haptic} from '../ui'
import {useStatView} from './StatRegion'
import {cleanPins, hasPin, loadPins, PINS_KEY, removePin, replacePin, togglePin, type DashboardPin} from './pins'

function readLocalPins() {
	try {
		return loadPins(localStorage.getItem(PINS_KEY))
	} catch {
		return []
	}
}

export function usePins() {
	const saved = useStatView()
	const pins = saved.pins ?? readLocalPins()
	const write = (next: DashboardPin[]) => saved.setPins(cleanPins(next) ?? [])
	const toggle = (pin: DashboardPin) => write(togglePin(pins, pin))
	const remove = (pin: DashboardPin) => write(removePin(pins, pin))
	const replace = (from: DashboardPin, to: DashboardPin) => {
		const next = replacePin(pins, from, to)
		if (next !== pins) write(next)
	}
	const commit = (next: DashboardPin[]) => {
		if (next !== pins) write(next)
	}
	return {pins, toggle, remove, replace, commit, has: (pin: DashboardPin) => hasPin(pins, pin)}
}

export function PinButton({pin, name}: {pin: DashboardPin; name: string; mini?: boolean}) {
	const {has, toggle} = usePins()
	const on = has(pin)
	return (
		<button
			type="button"
			className="btn small"
			aria-pressed={on}
			aria-label={on ? `Unpin ${name} from the dashboard` : `Pin ${name} to dashboard`}
			onClick={(e) => {
				e.stopPropagation()
				haptic(6)
				toggle(pin)
			}}
		>
			<Icon name="pin" size={16} />
			{on ? 'Pinned' : 'Pin'}
		</button>
	)
}
