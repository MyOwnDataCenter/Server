import {useEffect, useId, useRef, useState} from 'react'

import {appendTaskOutput, sudoPromptWaiting} from '../containers/setupTask'
import {Icon, type IconName} from '../icons'
import {haptic} from '../ui'

export function ConnectorTask({
	name,
	url,
	intro,
	action,
	runningLabel,
	icon = 'update',
	stale,
	autoStart = false,
	card = false,
	ignoreClose,
	onDone,
}: {
	name: string
	url: string
	intro: string
	action: string
	runningLabel: string
	icon?: IconName
	stale?: string
	autoStart?: boolean
	card?: boolean
	ignoreClose?: RegExp
	onDone?: () => void
}) {
	const [log, setLog] = useState('')
	const [answered, setAnswered] = useState(0)
	const [asks, setAsks] = useState(0)
	const [running, setRunning] = useState(false)
	const [problem, setProblem] = useState('')
	const password = useRef<HTMLInputElement>(null)
	const wsRef = useRef<WebSocket | null>(null)
	const wasWaiting = useRef(false)
	const fieldId = useId()
	const waiting = sudoPromptWaiting(log)
	const asking = running && asks > answered
	useEffect(() => () => wsRef.current?.close(), [])
	useEffect(() => {
		if (!running) return
		if (waiting && !wasWaiting.current) setAsks((n) => n + 1)
		wasWaiting.current = waiting
	}, [waiting, running])
	const start = () => {
		if (wsRef.current) return
		if (!url) return
		setProblem('')
		setLog('')
		setAnswered(0)
		setAsks(0)
		wasWaiting.current = false
		setRunning(true)
		const scheme = location.protocol === 'https:' ? 'wss:' : 'ws:'
		const ws = new WebSocket(`${scheme}//${location.host}${url}`)
		ws.binaryType = 'arraybuffer'
		wsRef.current = ws
		const dec = new TextDecoder()
		ws.onmessage = (e) => {
			if (typeof e.data === 'string') return
			const bytes = e.data instanceof ArrayBuffer ? new Uint8Array(e.data) : new Uint8Array(e.data)
			const chunk = dec.decode(bytes, {stream: true})
			setLog((prev) => appendTaskOutput(prev, chunk))
		}
		ws.onclose = (e) => {
			if (wsRef.current !== ws) return
			wsRef.current = null
			setRunning(false)
			const reason = String(e.reason || '')
			if (reason && !ignoreClose?.test(reason)) setProblem(/allow the that|isn’t a terminal or a desktop|doesn’t know that task/i.test(reason) ? (stale ?? `Update the connector on ${name}, then try again.`) : reason)
			onDone?.()
		}
	}
	const started = useRef(false)
	useEffect(() => {
		if (!autoStart || started.current) return
		started.current = true
		start()
	}, [autoStart])
	const sendPassword = () => {
		const ws = wsRef.current
		const el = password.current
		if (!ws || ws.readyState !== WebSocket.OPEN || !el) return
		const value = el.value
		el.value = ''
		setAnswered((n) => n + 1)
		ws.send(`${value}\n`)
	}
	return (
		<div className={card ? 'glass' : undefined} style={{display: 'grid', gap: card ? 12 : 8, padding: card ? 16 : 0, minWidth: 0}}>
			<span className="quiet">{intro}</span>
			{running || log ? (
				<pre className="mono" style={{fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-all', margin: 0, maxHeight: 240, overflow: 'auto', minHeight: 72}}>
					{log || (running ? 'Running…' : '')}
				</pre>
			) : null}
			{asking ? (
				<form
					onSubmit={(e) => {
						e.preventDefault()
						sendPassword()
					}}
					style={{display: 'grid', gap: 8}}
				>
					<div className="field">
						<label htmlFor={fieldId}>Password</label>
						<input id={fieldId} ref={password} type="password" autoComplete="off" autoFocus maxLength={256} spellCheck={false} />
					</div>
					<button type="submit" className="btn small">
						Continue
					</button>
				</form>
			) : null}
			{problem ? <span className="quiet">{problem}</span> : null}
			<div style={{display: 'flex', gap: 8, flexWrap: 'wrap'}}>
				<button type="button" className="btn small" disabled={running || !url} onClick={() => (haptic(6), start())}>
					{running ? <span className="spinner" /> : <Icon name={icon} size={15} />} {running ? runningLabel : action}
				</button>
				{running ? (
					<button type="button" className="btn small" onClick={() => wsRef.current?.close()}>
						Stop
					</button>
				) : null}
			</div>
		</div>
	)
}
