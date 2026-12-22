import type {DashboardPin, PendingMovePin} from './pins'
import {rememberMove} from './pins'
import {safeSession} from '../safeStorage'

export const MOVE_PIN_KEY = 'omarchy-server:move-pins'
export const MOVE_PIN_EVENT = 'omarchy-move-pin'
const JOB_ID = /^[0-9a-f]{16}$/

function isPin(value: unknown): value is DashboardPin {
	if (!value || typeof value !== 'object') return false
	const pin = value as DashboardPin
	return (pin.kind === 'machine' || pin.kind === 'vm' || pin.kind === 'app') && typeof pin.id === 'string' && pin.id.length > 0 && typeof pin.computer === 'string'
}

export function loadMovePins(raw: string | null): Record<string, PendingMovePin> {
	if (!raw) return {}
	try {
		const data = JSON.parse(raw) as unknown
		if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
		const out: Record<string, PendingMovePin> = {}
		for (const [id, value] of Object.entries(data)) {
			if (!JOB_ID.test(id) || !value || typeof value !== 'object') continue
			const row = value as PendingMovePin
			if (isPin(row.from) && isPin(row.to)) out[id] = {from: row.from, to: row.to}
		}
		return out
	} catch {
		return {}
	}
}

export function rememberMovePin(jobId: string, from: DashboardPin, to: DashboardPin) {
	const pending = rememberMove(loadMovePins(safeSession.get(MOVE_PIN_KEY)), jobId, from, to)
	safeSession.set(MOVE_PIN_KEY, JSON.stringify(pending))
	if (typeof window !== 'undefined') window.dispatchEvent(new Event(MOVE_PIN_EVENT))
}

export function saveMovePins(pending: Record<string, PendingMovePin>) {
	if (Object.keys(pending).length === 0) safeSession.remove(MOVE_PIN_KEY)
	else safeSession.set(MOVE_PIN_KEY, JSON.stringify(pending))
}
