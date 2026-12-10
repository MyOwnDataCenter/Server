// Toasts for this signed-in person. The box at the top, or the assistant's bubble, both read this list.
import {useQuery, useQueryClient} from '@tanstack/react-query'
import {createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode} from 'react'

import {mutate, query} from '../api'
import {liveRegionText} from '../focus'
import {Icon} from '../icons'
import {openToastPlace} from './open'
import {applyToastHolds, liveToasts, retryOwnedProblem, sameWaitingProblem, skipWaitingProblem, toastAfterHold, toastBar, toastExpireAt, TOAST_HOLD_MS, TOAST_LINGER_MS, TOAST_LONG_PRESS_MS, type ProblemFlight, type ToastRecord} from './view'

export const TOASTS_QUERY_KEY = ['toasts.list'] as const

type Boot = {session?: unknown; server?: {reachable?: boolean}} | null

type ToastApi = {
	rows: ToastRecord[]
	bubble: boolean
	claimBubble: (on: boolean) => void
	push: (text: string, error?: boolean) => void
	dismiss: (id: string) => void
	open: (row: ToastRecord) => void
	keep: (id: string, expireAt: number) => void
}

const EMPTY: ToastApi = {
	rows: [],
	bubble: false,
	claimBubble: () => {},
	push: () => {},
	dismiss: () => {},
	open: () => {},
	keep: () => {},
}

const Ctx = createContext<ToastApi>(EMPTY)

export function useAccountToasts() {
	return useContext(Ctx)
}

function signedInFrom(data: unknown) {
	const boot = data as Boot
	return !!boot?.session && !!boot?.server?.reachable
}

function useSignedIn() {
	const qc = useQueryClient()
	const [signedIn, setSignedIn] = useState(() => signedInFrom(qc.getQueryData(['bootstrap'])))
	useEffect(() => {
		const read = () => setSignedIn(signedInFrom(qc.getQueryData(['bootstrap'])))
		read()
		return qc.getQueryCache().subscribe((event) => {
			if (event.query.queryKey[0] !== 'bootstrap') return
			read()
		})
	}, [qc])
	return signedIn
}

function newToastId() {
	const bytes = new Uint8Array(8)
	crypto.getRandomValues(bytes)
	return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

function oneLine(text: string) {
	return String(text ?? '')
		.replace(/[\u0000-\u001f\u007f]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim()
		.slice(0, 240)
}

const EMPTY_ROWS: ToastRecord[] = []

// Drops a toast when its time is up. The countdown line is drawn on its own, every frame.
export function useToastClock(rows: readonly ToastRecord[]) {
	const [now, setNow] = useState(() => Date.now())
	const soon = rows.reduce<number>((at, row) => (row.expireAt != null && row.expireAt > now && row.expireAt < at ? row.expireAt : at), Infinity)
	useEffect(() => {
		if (!Number.isFinite(soon)) return
		const timer = window.setTimeout(() => setNow(Date.now()), Math.max(0, soon - Date.now()) + 30)
		return () => window.clearTimeout(timer)
	}, [soon])
	return now
}

function ToastLife({from, ms, paused, run}: {from: number; ms: number; paused: boolean; run: number}) {
	const ref = useRef<HTMLSpanElement>(null)
	useLayoutEffect(() => {
		const el = ref.current
		if (!el) return
		if (paused || !(ms > 0)) {
			el.style.transform = `scaleX(${from})`
			return
		}
		const start = performance.now()
		let frame = 0
		const tick = (t: number) => {
			const p = Math.min(1, (t - start) / ms)
			el.style.transform = `scaleX(${Math.max(0, from * (1 - p))})`
			if (p < 1) frame = requestAnimationFrame(tick)
		}
		el.style.transform = `scaleX(${from})`
		frame = requestAnimationFrame(tick)
		return () => cancelAnimationFrame(frame)
	}, [from, ms, paused, run])
	return <span ref={ref} className="toast-ttl" aria-hidden="true" />
}

export function ToastRow({
	row,
	onOpen,
	onDismiss,
	onKeep,
	variant,
}: {
	row: ToastRecord
	onOpen: (row: ToastRecord) => void
	onDismiss: (id: string) => void
	onKeep: (id: string, expireAt: number) => void
	variant: 'box' | 'bubble'
}) {
	const problem = row.level === 'problem'
	const [bar, setBar] = useState(() => toastBar(row, Date.now()))
	const [paused, setPaused] = useState(false)
	const [run, setRun] = useState(0)
	const life = useRef(bar ? {from: bar.from, ms: bar.ms, deadline: Date.now() + bar.ms} : {from: 1, ms: 0, deadline: 0})
	const holding = useRef(false)
	const frozen = useRef({left: 0, scale: 1})
	const swallow = useRef(false)
	const long = useRef(false)
	const arm = useRef(0)
	const origin = useRef<{x: number; y: number; id: number} | null>(null)
	const timed = row.expireAt != null && bar != null
	useEffect(() => () => window.clearTimeout(arm.current), [])

	const pause = () => {
		if (holding.current || !timed) return
		const left = Math.max(0, life.current.deadline - Date.now())
		const scale = life.current.ms > 0 ? life.current.from * (left / life.current.ms) : 0
		holding.current = true
		frozen.current = {left, scale}
		life.current = {from: scale, ms: left, deadline: Date.now() + left}
		setBar({from: scale, ms: left})
		setPaused(true)
		onKeep(row.id, toastAfterHold(left, TOAST_HOLD_MS, Date.now()))
	}
	const resume = (extra: number) => {
		if (!holding.current) return
		holding.current = false
		const ms = frozen.current.left + extra
		const from = extra > 0 ? 1 : frozen.current.scale
		const deadline = toastAfterHold(frozen.current.left, extra, Date.now())
		life.current = {from, ms, deadline}
		setBar({from, ms})
		setRun((n) => n + 1)
		setPaused(false)
		onKeep(row.id, deadline)
	}

	const problemClass = problem ? (variant === 'box' ? ' error' : ' problem') : ''
	return (
		<div
			className={`${variant === 'box' ? 'toast' : 'ac-say-row'}${problemClass}`}
			onPointerEnter={(e) => {
				if (e.pointerType === 'mouse') pause()
			}}
			onPointerLeave={(e) => {
				if (e.pointerType !== 'mouse') return
				if (long.current) return
				resume(0)
			}}
			onPointerDown={(e) => {
				if (e.pointerType === 'mouse' || !timed || e.button !== 0) return
				long.current = false
				origin.current = {x: e.clientX, y: e.clientY, id: e.pointerId}
				window.clearTimeout(arm.current)
				arm.current = window.setTimeout(() => {
					long.current = true
					pause()
				}, TOAST_LONG_PRESS_MS)
			}}
			onPointerMove={(e) => {
				const from = origin.current
				if (!from || e.pointerId !== from.id || long.current) return
				if (Math.hypot(e.clientX - from.x, e.clientY - from.y) < 12) return
				window.clearTimeout(arm.current)
				origin.current = null
			}}
			onPointerUp={() => {
				window.clearTimeout(arm.current)
				const wasLong = long.current
				long.current = false
				origin.current = null
				if (!wasLong) return
				swallow.current = true
				resume(TOAST_LINGER_MS)
			}}
			onPointerCancel={() => {
				window.clearTimeout(arm.current)
				const wasLong = long.current
				long.current = false
				origin.current = null
				if (wasLong) resume(TOAST_LINGER_MS)
			}}
			onClickCapture={(e) => {
				if (!swallow.current) return
				swallow.current = false
				e.preventDefault()
				e.stopPropagation()
			}}
		>
			{variant === 'box' && (
				<span className="ico">
					<Icon name={problem ? 'alert' : 'check'} size={15} stroke={2.6} />
				</span>
			)}
			{row.href ? (
				<button type="button" className={variant === 'box' ? 'toast-open' : 'ac-say-open'} onClick={() => onOpen(row)}>
					{row.text}
				</button>
			) : (
				<span className={variant === 'box' ? 'toast-text' : 'ac-say-text'}>{row.text}</span>
			)}
			<button type="button" className={variant === 'box' ? 'toast-x' : 'ac-say-x'} aria-label="Dismiss" onClick={() => onDismiss(row.id)}>
				<Icon name="close" size={14} />
			</button>
			{bar && <ToastLife from={bar.from} ms={bar.ms} paused={paused} run={run} />}
		</div>
	)
}

export function AccountToastProvider({children}: {children: ReactNode}) {
	const qc = useQueryClient()
	const signedIn = useSignedIn()
	const list = useQuery({
		queryKey: TOASTS_QUERY_KEY,
		queryFn: () => query<ToastRecord[]>('toasts.list'),
		enabled: signedIn,
		refetchInterval: signedIn ? 2500 : false,
		retry: false,
	})
	const [holds, setHolds] = useState<Record<string, number>>({})
	const listed = list.data ?? EMPTY_ROWS
	const raw = useMemo(() => applyToastHolds(listed, holds), [listed, holds])
	const baseNow = useToastClock(raw)
	const rows = liveToasts(raw, baseNow)
	useEffect(() => {
		if (!list.data) return
		const ids = new Set(list.data.map((row) => row.id))
		setHolds((current) => {
			let changed = false
			const next = {...current}
			for (const id of Object.keys(next)) {
				if (ids.has(id)) continue
				delete next[id]
				changed = true
			}
			return changed ? next : current
		})
	}, [list.data])
	const [bubble, setBubble] = useState(false)
	const claimBubble = useCallback((on: boolean) => setBubble(on), [])
	const dismiss = useCallback(
		(id: string) => {
			setHolds((current) => {
				if (!(id in current)) return current
				const next = {...current}
				delete next[id]
				return next
			})
			qc.setQueryData<ToastRecord[]>(TOASTS_QUERY_KEY, (current) => (current ?? []).filter((row) => row.id !== id))
			void mutate('toasts.dismiss', {id}).catch(() => {
				void qc.invalidateQueries({queryKey: TOASTS_QUERY_KEY})
			})
		},
		[qc],
	)
	const keep = useCallback(
		(id: string, expireAt: number) => {
			setHolds((current) => ({...current, [id]: expireAt}))
			qc.setQueryData<ToastRecord[]>(TOASTS_QUERY_KEY, (current) => (current ?? []).map((row) => (row.id === id && row.expireAt != null ? {...row, expireAt} : row)))
			void mutate('toasts.keep', {id, expireAt}).catch(() => {})
		},
		[qc],
	)
	const open = useCallback(
		(row: ToastRecord) => {
			if (row.href) openToastPlace(row.href)
			dismiss(row.id)
		},
		[dismiss],
	)
	const inflightProblems = useRef(new Map<string, ProblemFlight>())
	const signedInNow = useRef(signedIn)
	signedInNow.current = signedIn
	const sessionEpoch = useRef(0)
	const signedInSeen = useRef(signedIn)
	if (signedInSeen.current !== signedIn) {
		signedInSeen.current = signedIn
		sessionEpoch.current += 1
		inflightProblems.current.clear()
	}
	const push = useCallback(
		(text: string, error = false) => {
			if (!signedInNow.current) return
			const cleaned = oneLine(text)
			if (!cleaned) return
			const at = Date.now()
			const id = newToastId()
			const level = error ? 'problem' : 'note'
			const expireAt = toastExpireAt(at, error)
			const provisional: ToastRecord = {id, text: cleaned, at, href: null, expireAt, level}
			const epochAtStart = sessionEpoch.current
			// A waiting problem already on screen, or already on its way, is not painted again.
			// One that was only on its way is sent once more if that save fails.
			if (sameWaitingProblem(qc.getQueryData<ToastRecord[]>(TOASTS_QUERY_KEY) ?? [], provisional)) {
				const flight = inflightProblems.current.get(cleaned)
				if (flight) inflightProblems.current.set(cleaned, skipWaitingProblem(flight))
				return
			}
			if (level === 'problem' && expireAt == null) inflightProblems.current.set(cleaned, {id, again: false})
			qc.setQueryData<ToastRecord[]>(TOASTS_QUERY_KEY, (current) => [...(current ?? []), provisional])
			void mutate<ToastRecord>('toasts.add', {text: cleaned, href: null, expireAt, level})
				.then((row) => {
					const flight = inflightProblems.current.get(cleaned)
					if (flight?.id === id) inflightProblems.current.delete(cleaned)
					qc.setQueryData<ToastRecord[]>(TOASTS_QUERY_KEY, (current) => {
						const list = current ?? []
						const without = list.filter((item) => item.id !== id && item.id !== row.id)
						return [...without, row]
					})
				})
				.catch(() => {
					const again = retryOwnedProblem(inflightProblems.current.get(cleaned), id, sessionEpoch.current === epochAtStart)
					const flight = inflightProblems.current.get(cleaned)
					if (flight?.id === id) inflightProblems.current.delete(cleaned)
					qc.setQueryData<ToastRecord[]>(TOASTS_QUERY_KEY, (current) => (current ?? []).filter((item) => item.id !== id))
					void qc.invalidateQueries({queryKey: TOASTS_QUERY_KEY})
					if (again) push(text, error)
				})
		},
		[qc],
	)
	const value = useMemo(() => ({rows, bubble, claimBubble, push, dismiss, open, keep}), [rows, bubble, claimBubble, push, dismiss, open, keep])
	const head = rows[0] ?? null
	const [announcedId, setAnnouncedId] = useState<string | null>(null)
	useEffect(() => {
		if (!head) {
			setAnnouncedId(null)
			return
		}
		if (head.id === announcedId) return
		setAnnouncedId(head.id)
	}, [head, announcedId])
	const announced = head && head.id === announcedId ? head : null
	const live = liveRegionText(announced ? {text: announced.text, error: announced.level === 'problem'} : null)
	return (
		<Ctx.Provider value={value}>
			{children}
			<div className="sr-only" role="status" aria-live="polite" aria-atomic="true">
				{live.status}
			</div>
			<div className="sr-only" role="alert" aria-live="assertive" aria-atomic="true">
				{live.alert}
			</div>
		</Ctx.Provider>
	)
}

export function AccountToastStack() {
	const {rows, bubble, dismiss, open, keep} = useAccountToasts()
	if (bubble || rows.length === 0) return null
	return (
		<div className="toast-stack">
			{rows.map((row) => (
				<ToastRow key={row.id} row={row} onOpen={open} onDismiss={dismiss} onKeep={keep} variant="box" />
			))}
		</div>
	)
}
