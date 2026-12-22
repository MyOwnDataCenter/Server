import {useQuery} from '@tanstack/react-query'
import {useEffect, useState} from 'react'

import {query} from '../api'
import {TreeFile, TreeFolder, type TreeActions} from './FileTree'
import {Icon} from '../icons'

type Entry = {name: string; size: number; mtime: number | null; dir: boolean}

export function ComputerFolder({id, rel, actions}: {id: string; rel: string; actions: TreeActions}) {
	const [rest, setRest] = useState<Entry[]>([])
	const [cursor, setCursor] = useState<number | null>(null)
	const [paging, setPaging] = useState(false)
	const [pageError, setPageError] = useState<string | null>(null)
	const listing = useQuery({
		queryKey: ['swarm.files.list', id, rel, 0],
		queryFn: () => query<{path: string; entries: Entry[]; truncated?: boolean; next?: number}>('swarm.files.list', {id, path: rel}),
	})
	useEffect(() => {
		setRest([])
		setCursor(null)
		setPageError(null)
	}, [id, rel])
	const entries = [...(listing.data?.entries ?? []), ...rest]
	const next = rest.length ? cursor : (listing.data?.next ?? null)
	if (listing.isLoading) return <div className="skeleton" style={{height: 160, borderRadius: 20}} />
	if (listing.error) {
		return (
			<div className="error" role="alert">
				<Icon name="alert" size={18} />
				{(listing.error as Error).message}
			</div>
		)
	}
	const source = {kind: 'computer' as const, id}
	const showMore = async () => {
		if (next == null || paging) return
		setPaging(true)
		setPageError(null)
		try {
			const page = await query<{entries: Entry[]; truncated?: boolean; next?: number}>('swarm.files.list', {id, path: rel, offset: next})
			setRest((rows) => [...rows, ...page.entries])
			setCursor(page.truncated && typeof page.next === 'number' ? page.next : null)
		} catch (error) {
			setPageError((error as Error).message)
		} finally {
			setPaging(false)
		}
	}
	return (
		<>
			{entries.length === 0 ? (
				<div className="glass empty">
					<b>Empty folder</b>
				</div>
			) : (
				<ul className="ftree glass ftree-root" role="tree">
					{entries.map((entry) => {
						const next = rel ? `${rel}/${entry.name}` : entry.name
						return entry.dir ? (
							<TreeFolder key={next} source={source} path={next} name={entry.name} depth={0} actions={actions} />
						) : (
							<TreeFile key={next} source={source} path={next} name={entry.name} size={entry.size} depth={0} actions={actions} />
						)
					})}
				</ul>
			)}
			{pageError && (
				<div className="error" role="alert">
					<Icon name="alert" size={18} />
					{pageError}
				</div>
			)}
			{next != null && (
				<button type="button" className="btn" style={{marginTop: 12}} disabled={paging} onClick={() => void showMore()}>
					{paging ? 'Loading…' : 'Show more'}
				</button>
			)}
			<div className="nu-status">
				{entries.length} item{entries.length === 1 ? '' : 's'}
			</div>
		</>
	)
}
