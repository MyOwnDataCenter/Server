import {useQuery} from '@tanstack/react-query'
import {useState} from 'react'

import {query} from './api'
import {useSave} from './screens/formSheet'
import {Field} from './ui'

type BufferChoice = {fixed?: number; percent?: number}
type Buffers = {disk?: BufferChoice; memory?: BufferChoice}

export function ResourceBuffers() {
	const saved = useQuery({
		queryKey: ['resource.buffers.get'],
		queryFn: () => query<Buffers>('resource.buffers.get'),
		retry: false,
	})
	const save = useSave()
	const [diskPercent, setDiskPercent] = useState('')
	const [memoryPercent, setMemoryPercent] = useState('')
	const disk = saved.data?.disk
	const memory = saved.data?.memory
	return (
		<div className="fold-pad">
			<p className="muted">A missing buffer is 10% of that resource. The larger of a fixed amount and a percent is kept.</p>
			<Field label="Disk percent" hint={disk?.percent != null ? `Saved ${disk.percent}%` : 'Default 10%'} control={<input value={diskPercent} onChange={(event) => setDiskPercent(event.target.value)} inputMode="decimal" />} />
			<Field label="Memory percent" hint={memory?.percent != null ? `Saved ${memory.percent}%` : 'Default 10%'} control={<input value={memoryPercent} onChange={(event) => setMemoryPercent(event.target.value)} inputMode="decimal" />} />
			<button
				className="btn small"
				disabled={save.isPending}
				onClick={() => {
					const next: Buffers = {}
					if (diskPercent !== '') next.disk = {percent: Number(diskPercent)}
					if (memoryPercent !== '') next.memory = {percent: Number(memoryPercent)}
					save.mutate({path: 'resource.buffers.set', input: next, done: 'Resource buffers saved', refresh: ['resource.buffers.get']})
				}}
			>
				Save buffers
			</button>
		</div>
	)
}
