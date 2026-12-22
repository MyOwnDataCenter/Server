import {useEffect, useState, useSyncExternalStore} from 'react'

export type AssistantPhase = 'idle' | 'thinking' | 'responding' | 'working' | 'error'
export type AssistantActivity = {
	phase: AssistantPhase
	pending: number
	composing: boolean
	successAt: number
	activeAt: number
	open: boolean
}

function idleActivity(): AssistantActivity {
	return {phase: 'idle', pending: 0, composing: false, successAt: 0, activeAt: Date.now(), open: false}
}

let state: AssistantActivity = idleActivity()
const listeners = new Set<() => void>()

export function resetAssistantActivity() {
	state = idleActivity()
	for (const l of listeners) l()
}

export function setAssistantActivity(patch: Partial<AssistantActivity>) {
	const next = {...state, ...patch}
	if (patch.phase && patch.phase !== 'idle') next.activeAt = Date.now()
	if (patch.composing || patch.open || patch.successAt) next.activeAt = Date.now()
	if ((Object.keys(next) as (keyof AssistantActivity)[]).every((k) => next[k] === state[k])) return
	state = next
	for (const l of listeners) l()
}
export const assistantActivity = () => state
const subscribe = (l: () => void) => (listeners.add(l), () => listeners.delete(l))
export const useAssistantActivity = () => useSyncExternalStore(subscribe, assistantActivity, assistantActivity)

export type CharacterState = 'idle' | 'hover' | 'listening' | 'thinking' | 'responding' | 'working' | 'success' | 'error' | 'sleeping'
export const SUCCESS_MS = 2600
export const SLEEP_MS = 10 * 60_000

export function characterState(a: AssistantActivity, {hover = false, reactions = true, now = Date.now()} = {}): CharacterState {
	if (!reactions) return hover ? 'hover' : 'idle'
	if (a.phase === 'error') return 'error'
	if (a.successAt && now - a.successAt < SUCCESS_MS) return 'success'
	if (a.phase === 'working') return 'working'
	if (a.phase === 'responding') return 'responding'
	if (a.phase === 'thinking') return 'thinking'
	if (a.composing) return 'listening'
	if (hover) return 'hover'
	if (!a.open && a.pending === 0 && now - a.activeAt > SLEEP_MS) return 'sleeping'
	return 'idle'
}

export function useAssistantAnimationState({hover = false, reactions = true}: {hover?: boolean; reactions?: boolean} = {}): CharacterState {
	const a = useAssistantActivity()
	const [now, setNow] = useState(() => Date.now())
	useEffect(() => {
		const success = a.successAt ? a.successAt + SUCCESS_MS - Date.now() : -1
		const sleep = a.activeAt + SLEEP_MS - Date.now()
		const wait = [success, sleep].filter((ms) => ms > 0)
		if (!wait.length) return
		const t = window.setTimeout(() => setNow(Date.now()), Math.min(...wait) + 50)
		return () => window.clearTimeout(t)
	}, [a.successAt, a.activeAt, now])
	return characterState(a, {hover, reactions, now})
}
