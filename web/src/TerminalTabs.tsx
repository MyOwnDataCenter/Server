import {useEffect, useRef, useState, type ComponentProps} from 'react'
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'
import {mutate, query} from './api'
import {Icon} from './icons'
import {rovingKeyDown, rovingTabIndex, TAB_SELECTOR} from './roving'
import {TerminalScreen} from './Terminal'
import {tabStripWheel} from './terminalClose'
import {haptic, useConfirm, useToast} from './ui'

const MAIN = 'main'
const MAX_TABS = 10
const KEY = 'modc.terminal.tab'

type TabProps = Omit<ComponentProps<typeof TerminalScreen>, 'session' | 'tabs'>

export function terminalScope(props: TabProps): {id: string; persistent: boolean; input?: Record<string, string>; storageKey: string} {
	const agentId = props.agent?.id
	const appId = props.app?.id
	const container = props.container
	if (container && (container.agentId || agentId)) return {id: `once:container:${container.agentId || agentId}:${container.name}:${container.mode ?? 'shell'}`, persistent: false, storageKey: ''}
	if (agentId && appId) return {id: `once:app:${agentId}:${appId}`, persistent: false, storageKey: ''}
	if (agentId) return {id: `agent:${agentId}`, persistent: true, input: {agentId}, storageKey: `modc.terminal.tab:agent:${agentId}`}
	if (appId) return {id: `app:${appId}`, persistent: true, input: {appId}, storageKey: `modc.terminal.tab:app:${appId}`}
	if (container) return {id: `container:${container.name}:${container.mode ?? 'shell'}`, persistent: true, input: {containerId: container.name, mode: container.mode ?? 'shell'}, storageKey: `modc.terminal.tab:container:${container.name}:${container.mode ?? 'shell'}`}
	return {id: 'server', persistent: true, storageKey: KEY}
}

export function nextTabName(tabs: string[]) {
	const used = tabs.map((t) => (t === MAIN ? 1 : Number(t))).filter((n) => Number.isInteger(n))
	return String(Math.max(1, ...used) + 1)
}
export function sortTabs(tabs: string[]) {
	return [...new Set([MAIN, ...tabs])].sort((a, b) => (a === MAIN ? -1 : b === MAIN ? 1 : a.localeCompare(b, undefined, {numeric: true})))
}

export function TerminalTabs(props: TabProps) {
	const scope = terminalScope(props)
	return <TerminalTabSet key={scope.id} {...props} />
}

function TerminalTabSet(props: TabProps) {
	const scope = terminalScope(props)
	const qc = useQueryClient()
	const toast = useToast()
	const confirm = useConfirm()
	const listed = useQuery({
		queryKey: ['terminal.tabs', scope.id],
		enabled: scope.persistent,
		queryFn: () => query<{tabs: string[]}>('terminal.tabs', scope.input),
	})
	const [opened, setOpened] = useState<string[]>([])
	const [closed, setClosed] = useState<string[]>([])
	const fromServer = scope.persistent && listed.data?.tabs ? listed.data.tabs : []
	const open = sortTabs([...fromServer, ...opened]).filter((t) => !closed.includes(t))
	const tabs = open.length ? open : [MAIN]
	const [active, setActive] = useState<string>(() => {
		if (!scope.persistent) return MAIN
		try {
			return localStorage.getItem(scope.storageKey) || MAIN
		} catch {
			return MAIN
		}
	})
	const current = tabs.includes(active) ? active : MAIN
	useEffect(() => {
		if (!scope.persistent) return
		try {
			localStorage.setItem(scope.storageKey, current)
		} catch {
		}
	}, [current, scope.persistent, scope.storageKey])
	const strip = useRef<HTMLDivElement>(null)
	useEffect(() => {
		strip.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({block: 'nearest', inline: 'nearest'})
	}, [current])
	useEffect(() => {
		const el = strip.current
		if (!el) return
		const onWheel = (e: WheelEvent) => {
			if (el.scrollWidth <= el.clientWidth + 1) return
			const delta = tabStripWheel(e.deltaX, e.deltaY)
			if (!delta) return
			e.preventDefault()
			el.scrollLeft += delta
		}
		el.addEventListener('wheel', onWheel, {passive: false})
		return () => el.removeEventListener('wheel', onWheel)
	}, [])

	const close = useMutation({
		mutationFn: (tab: string) => mutate<{tabs: string[]}>('terminal.closeTab', {...(scope.input ?? {}), tab}),
		onSuccess: (r, tab) => {
			qc.setQueryData(['terminal.tabs', scope.id], r)
			setOpened((o) => o.filter((t) => t !== tab))
		},
		onError: (e, tab) => {
			setClosed((c) => c.filter((t) => t !== tab))
			toast((e as Error).message, true)
		},
	})
	const add = () => {
		if (tabs.length >= MAX_TABS) return toast(`Up to ${MAX_TABS} terminal tabs`, true)
		haptic(6)
		const name = nextTabName(tabs)
		setOpened((o) => [...o, name])
		setClosed((c) => c.filter((t) => t !== name))
		setActive(name)
	}
	const drop = (tab: string) => {
		const i = tabs.indexOf(tab)
		if (tab === current) setActive(tabs[i + 1] ?? tabs[i - 1] ?? MAIN)
		setClosed((c) => (c.includes(tab) ? c : [...c, tab]))
		if (!scope.persistent) {
			setOpened((o) => o.filter((t) => t !== tab))
			return
		}
		close.mutate(tab)
	}
	const remove = async (tab: string) => {
		haptic(6)
		const ok = await confirm({
			title: `Close ${label(tab, tabs)}?`,
			body: scope.persistent
				? 'Its shell ends, along with anything still running in it. The other tabs keep running.'
				: 'Its shell ends. A tab here is a new shell, and it ends when you leave it.',
			confirm: 'Close tab',
			icon: 'close',
		})
		if (!ok) return
		drop(tab)
	}

	const bar = (
		<div className="term-tabs" role="tablist" aria-label="Terminal tabs" ref={strip} onKeyDown={(e) => rovingKeyDown(e, TAB_SELECTOR, 'horizontal')}>
			{tabs.map((t, index) => (
				<div key={t} className={`term-tab${t === current ? ' on' : ''}`}>
					<button type="button" role="tab" aria-selected={t === current} tabIndex={rovingTabIndex(t === current, index, true)} className="term-tab-name" onClick={() => (haptic(4), setActive(t))}>
						<Icon name="terminal" size={14} />
						{label(t, tabs)}
					</button>
					{tabs.length > 1 && (
						<button type="button" className="term-tab-x" aria-label={`Close ${label(t, tabs)}`} title="Close tab" onClick={() => void remove(t)} disabled={close.isPending}>
							<Icon name="close" size={13} />
						</button>
					)}
				</div>
			))}
			<button type="button" className="term-tab-add" aria-label="New tab" title="New tab" onClick={add}>
				<Icon name="plus" size={16} />
			</button>
		</div>
	)
	const input = useRef(props.input)
	const first = useRef(current)
	return <TerminalScreen {...props} input={current === first.current ? input.current : undefined} session={current === MAIN ? undefined : current} tabs={bar} onCloseTab={tabs.length > 1 ? () => drop(current) : undefined} />
}

function label(tab: string, tabs: string[]) {
	return `Terminal ${tabs.indexOf(tab) + 1}`
}
