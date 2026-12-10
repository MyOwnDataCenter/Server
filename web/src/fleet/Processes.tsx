// What's using a computer's memory and processor, by program, with Close for your own programs.
// Opened from a computer's page, under its gauges.
import {useMutation, useQuery, useQueryClient} from '@tanstack/react-query'
import {useEffect, useState, type CSSProperties} from 'react'

import {mutate, query} from '../api'
import {Icon} from '../icons'
import {Row, Segmented, Sheet, SheetHeader, bytes, haptic, useConfirm, useToast} from '../ui'

export type ProcessGroup = {id: string; name: string; user: string; mine: boolean; keep: string; count: number; mem: number; cpu: number; pids: number[]}
export type ProcessList = {groups: ProcessGroup[]; more: number; memTotal: number; cores: number; at: number}
export type ProcessTarget = {api: 'server'; name: string} | {api: 'swarm'; id: string; name: string}

type SortBy = 'mem' | 'cpu'

/** Largest first by memory or by processor; ties by name, so rows don't jump. */
export function sortGroups(groups: readonly ProcessGroup[], by: SortBy) {
	return [...groups].sort((a, b) => b[by] - a[by] || a.name.localeCompare(b.name))
}

/** "2.1 GB · 26%" of the whole memory, and the processor share. */
export function groupLine(g: ProcessGroup, memTotal: number) {
	const share = memTotal > 0 ? Math.round((100 * g.mem) / memTotal) : null
	return {mem: `${bytes(g.mem)}${share !== null && share >= 1 ? ` · ${share}%` : ''}`, cpu: `${g.cpu >= 10 ? Math.round(g.cpu) : g.cpu.toFixed(1)}% CPU`}
}

export function ProcessesRow({target, disabled = false, sub}: {target: ProcessTarget; disabled?: boolean; sub?: string}) {
	const [open, setOpen] = useState(false)
	return (
		<>
			<Row icon="memory" color="#22c55e" label="What’s running" sub={sub ?? 'See what uses memory and CPU, and close a program'} onClick={disabled ? undefined : () => (haptic(8), setOpen(true))} disabled={disabled} />
			{open && <ProcessesSheet target={target} onClose={() => setOpen(false)} />}
		</>
	)
}

export function ProcessesSheet({target, onClose}: {target: ProcessTarget; onClose: () => void}) {
	const qc = useQueryClient()
	const toast = useToast()
	const confirm = useConfirm()
	const [by, setBy] = useState<SortBy>('mem')
	// Programs asked to close, and when: one still running after a few seconds can be forced.
	const [asked, setAsked] = useState<Record<string, number>>({})
	const key = target.api === 'server' ? ['system.processes'] : ['swarm.processes', target.id]
	const list = useQuery({
		queryKey: key,
		queryFn: () => (target.api === 'server' ? query<ProcessList>('system.processes') : query<ProcessList>('swarm.processes', {id: target.id})),
		refetchInterval: 3000,
		retry: false,
	})
	const [, tick] = useState(0)
	useEffect(() => {
		if (!Object.keys(asked).length) return
		const t = setInterval(() => tick((n) => n + 1), 1000)
		return () => clearInterval(t)
	}, [asked])
	const end = useMutation({
		mutationFn: (p: {group: ProcessGroup; force: boolean}) =>
			target.api === 'server'
				? mutate<{ended: number}>('system.endProcesses', {name: p.group.name, pids: p.group.pids, force: p.force})
				: mutate<{ended: number}>('swarm.endProcesses', {id: target.id, name: p.group.name, pids: p.group.pids, force: p.force}),
		onSuccess: (r, p) => {
			toast(r.ended ? (p.force ? `${p.group.name} was forced to close` : `Asked ${p.group.name} to close`) : `${p.group.name} had already closed`)
			if (!p.force) setAsked((a) => ({...a, [p.group.id]: Date.now()}))
			setTimeout(() => void qc.invalidateQueries({queryKey: key}), 600)
		},
		onError: (e) => toast((e as Error).message, true),
	})
	const close = async (g: ProcessGroup, force: boolean) => {
		if (end.isPending) return
		const ok = await confirm({
			title: force ? `Force ${g.name} to close?` : `Close ${g.name}?`,
			body: force
				? `It didn’t close when asked. Forcing ends ${g.count > 1 ? `all ${g.count} of its processes` : 'it'} right away, and anything unsaved in it is lost.`
				: `${g.name} is asked to quit${g.count > 1 ? ` (${g.count} processes)` : ''}, the same as closing its window. Anything unsaved in it may be lost.`,
			confirm: force ? 'Force close' : 'Close',
			danger: true,
			icon: 'stop',
		})
		if (ok) end.mutate({group: g, force})
	}
	const data = list.data
	const rows = data ? sortGroups(data.groups, by) : []
	const used = data ? data.groups.reduce((n, g) => n + g.mem, 0) : 0
	const now = Date.now()
	return (
		<Sheet open onClose={onClose} label={`What’s running on ${target.name}`} tall>
			<SheetHeader icon={<Icon name="memory" size={30} />} title="What’s running" subtitle={`On ${target.name}`} onClose={onClose} />
			<Segmented
				label="Sort by"
				value={by}
				options={[
					{id: 'mem', label: 'Memory'},
					{id: 'cpu', label: 'CPU'},
				]}
				onChange={setBy}
			/>
			{list.isLoading && <p className="muted">Looking…</p>}
			{list.error && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{(list.error as Error).message}
				</div>
			)}
			{data && (
				<p className="subtitle" style={{margin: '0 4px 10px'}}>
					{data.memTotal ? `These programs use ${bytes(used)} of ${bytes(data.memTotal)} memory.` : `These programs use ${bytes(used)} of memory.`}
					{data.more ? ` ${data.more} smaller ones aren’t shown.` : ''}
				</p>
			)}
			{data && (
				<div className="glass group" style={{'--inset': '62px'} as CSSProperties}>
					{rows.map((g) => {
						const line = groupLine(g, data.memTotal)
						const stuck = asked[g.id] && now - asked[g.id] > 4000
						const share = by === 'mem' ? (data.memTotal ? g.mem / data.memTotal : 0) : g.cpu / 100
						return (
							<Row
								key={g.id}
								icon={by === 'mem' ? 'memory' : 'cpu'}
								color={g.keep ? '#8e8e93' : share > 0.25 ? '#ef5350' : share > 0.1 ? '#f59e0b' : '#22c55e'}
								label={g.count > 1 ? `${g.name} ×${g.count}` : g.name}
								sub={`${by === 'mem' ? `${line.mem} · ${line.cpu}` : `${line.cpu} · ${line.mem}`}${g.keep && g.keep !== g.name ? ` · ${g.keep}` : stuck ? ' · Still running' : ''}`}
								trailing={
									g.keep ? undefined : (
										<button type="button" className={stuck ? 'btn small danger' : 'btn small'} disabled={end.isPending} aria-label={`${stuck ? 'Force close' : 'Close'} ${g.name}`} onClick={() => void close(g, !!stuck)}>
											{stuck ? 'Force close' : 'Close'}
										</button>
									)
								}
							/>
						)
					})}
				</div>
			)}
			{data && (
				<p className="footer-note" style={{textAlign: 'left'}}>
					Updates every few seconds. Programs that run as another user, My Own Data Center itself, and your sign-in session can’t be closed from here.
				</p>
			)}
		</Sheet>
	)
}
