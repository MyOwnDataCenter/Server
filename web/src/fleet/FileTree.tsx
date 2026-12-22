import {useQuery} from '@tanstack/react-query'
import {useEffect, useState} from 'react'

import {query, type FileEntry, type Listing} from '../api'
import {PasteMenu} from '../clips/PasteMenu'
import {Icon, type IconName} from '../icons'
import {bytes, haptic} from '../ui'
import {listedHomeFolder} from './filePlaces'
import {MORE_ICONS, MoreMenu, type MoreItem} from './MoreMenu'
import {useExtraActions} from './useExtraActions'

export type TreeSource = {kind: 'server'} | {kind: 'computer'; id: string} | {kind: 'container'; name: string; hostId: string}

type Node = {name: string; path: string; dir: boolean; size?: number; entry?: FileEntry}

const join = (rel: string, name: string) => (rel ? `${rel}/${name}` : name)

const PAGE = 1000

function useChildren(source: TreeSource, path: string, limit: number) {
	return useQuery({
		queryKey: source.kind === 'server' ? ['files.list', path, 'name', limit] : source.kind === 'container' ? ['containers.files', source.hostId, source.name, path] : ['swarm.files.list', source.id, path, 0],
		queryFn: async (): Promise<{nodes: Node[]; more: boolean; next: number | null}> => {
			if (source.kind === 'server') {
				const listing = await query<Listing>('files.list', {path, sortBy: 'name', sortOrder: 'ascending', limit})
				return {nodes: listing.files.map((f) => ({name: f.name, path: f.path, dir: f.type === 'directory', size: f.size, entry: f})), more: !!listing.hasMore, next: null}
			}
			if (source.kind === 'container') {
				const listing = await query<{entries: {name: string; type: string; size: number | null}[]}>('containers.files', {
					name: source.name,
					path: path || '/',
					...(source.hostId !== 'server' ? {hostId: source.hostId} : {}),
				})
				const base = !path || path === '/' ? '' : path.replace(/\/$/, '')
				return {
					nodes: listing.entries.map((e) => ({name: e.name, path: `${base}/${e.name}`, dir: e.type === 'folder', size: e.size ?? undefined})),
					more: false,
					next: null,
				}
			}
			const listing = await query<{entries: {name: string; size: number; dir: boolean}[]; truncated?: boolean; next?: number}>('swarm.files.list', {id: source.id, path})
			return {
				nodes: listing.entries.map((e) => ({name: e.name, path: join(path, e.name), dir: e.dir, size: e.size})),
				more: !!listing.truncated && typeof listing.next === 'number',
				next: typeof listing.next === 'number' ? listing.next : null,
			}
		},
		staleTime: 10_000,
		placeholderData: (previous) => previous,
	})
}

export type TreeNodeRef = {path: string; name: string; entry?: FileEntry; size?: number; dir?: boolean}

export type TreeActions = {
	onOpenFolder: (source: TreeSource, path: string) => void
	onOpenFile: (source: TreeSource, node: TreeNodeRef) => void
	onCopy?: (source: TreeSource, node: TreeNodeRef) => void
	onToServer?: (source: TreeSource, node: TreeNodeRef) => void
	onCut?: (source: TreeSource, node: TreeNodeRef) => void
	onDelete?: (source: TreeSource, node: TreeNodeRef) => void
	onNewFolder?: (source: TreeSource, node: TreeNodeRef) => void
	onRename?: (source: TreeSource, node: TreeNodeRef) => void
	onFavorite?: (source: TreeSource, node: TreeNodeRef) => void
	onDownload?: (source: TreeSource, node: TreeNodeRef) => void
	onShare?: (source: TreeSource, node: TreeNodeRef) => void
	paste?: {
		clipboard: boolean
		onClipboard: (source: TreeSource, path: string) => void
		onClipBook: (source: TreeSource, path: string) => void
	}
}

function fileGlyph(name: string): IconName {
	const ext = name.split('.').pop()?.toLowerCase() ?? ''
	if (['txt', 'md', 'log', 'json'].includes(ext)) return 'file-text'
	if (['csv', 'ods', 'xls', 'xlsx'].includes(ext)) return 'sheet'
	if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic'].includes(ext)) return 'image'
	if (ext === 'pdf') return 'pdf'
	if (['zip', 'gz', 'tgz', '7z', 'rar'].includes(ext)) return 'zip'
	return 'file'
}

function Act({label, title, icon, onClick}: {label: string; title: string; icon: IconName; onClick: () => void}) {
	return (
		<button
			type="button"
			className="ftree-go"
			aria-label={label}
			title={title}
			onPointerDown={(e) => e.stopPropagation()}
			onClick={(e) => (e.stopPropagation(), haptic(5), onClick())}
		>
			<Icon name={icon} size={16} />
		</button>
	)
}

export function TreeChildren({source, path, depth, actions}: {source: TreeSource; path: string; depth: number; actions: TreeActions}) {
	const [limit, setLimit] = useState(PAGE)
	const [rest, setRest] = useState<Node[]>([])
	const [cursor, setCursor] = useState<number | null>(null)
	const [paging, setPaging] = useState(false)
	const [pageError, setPageError] = useState<string | null>(null)
	const place = source.kind === 'computer' ? source.id : source.kind === 'container' ? `${source.hostId}/${source.name}` : 'server'
	const children = useChildren(source, path, limit)
	useEffect(() => {
		setRest([])
		setCursor(null)
		setPageError(null)
	}, [path, place])
	if (children.isLoading) return <div className="ftree-note" style={{'--depth': depth} as React.CSSProperties}>Loading…</div>
	if (children.error) return <div className="ftree-note error-text" style={{'--depth': depth} as React.CSSProperties}>{(children.error as Error).message}</div>
	const nodes = [...(children.data?.nodes ?? []), ...rest].sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name, undefined, {numeric: true}))
	const next = rest.length ? cursor : (children.data?.next ?? null)
	const more = source.kind === 'server' ? !!children.data?.more : next != null
	const showMore = async () => {
		if (source.kind === 'server') return setLimit((n) => n + PAGE)
		if (source.kind !== 'computer' || next == null || paging) return
		setPaging(true)
		setPageError(null)
		try {
			const listing = await query<{entries: {name: string; size: number; dir: boolean}[]; truncated?: boolean; next?: number}>('swarm.files.list', {id: source.id, path, offset: next})
			setRest((rows) => [...rows, ...listing.entries.map((e) => ({name: e.name, path: join(path, e.name), dir: e.dir, size: e.size}))])
			setCursor(listing.truncated && typeof listing.next === 'number' ? listing.next : null)
		} catch (error) {
			setPageError((error as Error).message)
		} finally {
			setPaging(false)
		}
	}
	if (!nodes.length && !more) return <div className="ftree-note" style={{'--depth': depth} as React.CSSProperties}>Empty folder</div>
	return (
		<ul className="ftree" role="group">
			{nodes.map((n) =>
				n.dir ? (
					<TreeFolder key={n.path} source={source} path={n.path} name={n.name} depth={depth} entry={n.entry} actions={actions} />
				) : (
					<TreeFile key={n.path} source={source} path={n.path} name={n.name} size={n.size} depth={depth} entry={n.entry} actions={actions} />
				),
			)}
			{pageError && (
				<li>
					<div className="ftree-note error-text" style={{'--depth': depth} as React.CSSProperties}>{pageError}</div>
				</li>
			)}
			{more && (
				<li>
					<button type="button" className="ftree-row ftree-more" style={{'--depth': depth} as React.CSSProperties} disabled={paging} onClick={() => void showMore()}>
						<span className="ftree-chev" />
						{paging ? 'Loading…' : 'Show more'}
					</button>
				</li>
			)}
		</ul>
	)
}

function extraButtons(name: string, shown: MoreItem[], onPick: (id: string) => void) {
	return shown.map((item) => (
		<Act key={item.id} label={`${item.label} ${name}`} title={item.label} icon={MORE_ICONS[item.id] ?? 'dots'} onClick={() => onPick(item.id)} />
	))
}

export function TreeFile({source, path, name, size, depth, entry, actions}: {source: TreeSource; path: string; name: string; size?: number; depth: number; entry?: FileEntry; actions: TreeActions}) {
	const node = {path, name, entry, dir: false}
	const extras: MoreItem[] = []
	if (actions.onCut) extras.push({id: 'cut', label: 'Cut'})
	if (actions.onDelete) extras.push({id: 'trash', label: 'Move to Trash'})
	if (actions.onDownload && (source.kind === 'container' || (source.kind === 'server' && (entry?.operations as readonly string[] | undefined)?.includes('download')))) extras.push({id: 'download', label: 'Download'})
	if (actions.onRename) extras.push({id: 'rename', label: 'Rename'})
	if (actions.onFavorite && source.kind !== 'container') extras.push({id: 'favorite', label: 'Favorite'})
	const toServer = (source.kind === 'computer' || source.kind === 'container') && !!actions.onToServer
	const canCopy = !!actions.onCopy
	const pinned = (canCopy ? 1 : 0) + (toServer ? 1 : 0) + 1
	const {rowRef, nameRef, extra} = useExtraActions(pinned, extras.length)
	const pick = (id: string) => {
		if (id === 'cut') actions.onCut?.(source, node)
		else if (id === 'trash') actions.onDelete?.(source, node)
		else if (id === 'download') actions.onDownload?.(source, node)
		else if (id === 'rename') actions.onRename?.(source, node)
		else if (id === 'favorite') actions.onFavorite?.(source, node)
	}
	return (
		<li>
			<div ref={rowRef} className="ftree-row" style={{'--depth': depth} as React.CSSProperties}>
				<span className="ftree-chev" />
				<Icon name={fileGlyph(name)} size={16} />
				<span ref={nameRef} className="ftree-name">{name}</span>
				{size != null && <span className="ftree-size">{bytes(size)}</span>}
				<span className="ftree-acts">
					{toServer && <Act label={`To Server ${name}`} title="To Server" icon="server" onClick={() => actions.onToServer?.(source, node)} />}
					{canCopy && <Act label={`Copy ${name}`} title="Copy" icon="copy" onClick={() => actions.onCopy?.(source, node)} />}
					{extraButtons(name, extras.slice(0, extra), pick)}
					{extra < extras.length && <MoreMenu name={name} items={extras.slice(extra)} onPick={pick} />}
					<Act label={`Open ${name}`} title="Open" icon="open" onClick={() => actions.onOpenFile(source, {...node, size})} />
				</span>
			</div>
		</li>
	)
}

export function TreeFolder({source, path, name, depth, entry, actions, icon = 'folder', sub, open: startOpen = false}: {source: TreeSource; path: string; name: string; depth: number; entry?: FileEntry; actions: TreeActions; icon?: IconName; sub?: string; open?: boolean}) {
	const [open, setOpen] = useState(startOpen)
	const glyph = open && icon === 'folder' ? 'folder-open' : icon
	const node = {path, name, entry, dir: true}
	const canMake = !!actions.onNewFolder && (source.kind === 'container' || source.kind === 'computer' || !entry || entry.operations.includes('writable'))
	const canTrash = !!actions.onDelete && (source.kind === 'container' || source.kind === 'computer' || !!entry?.operations.includes('trash'))
	const sharePath = entry?.path ?? (path.startsWith('/') ? path : '')
	const extras: MoreItem[] = []
	if (canMake) extras.push({id: 'new-folder', label: 'New folder'})
	if (canTrash) extras.push({id: 'trash', label: 'Move to Trash'})
	if (actions.onRename) extras.push({id: 'rename', label: 'Rename'})
	if (actions.onCut) extras.push({id: 'move', label: 'Move'})
	if (actions.onDownload && (source.kind === 'server' || source.kind === 'container')) extras.push({id: 'download-zip', label: 'Download zip'})
	if (actions.onFavorite && source.kind !== 'container') extras.push({id: 'favorite', label: 'Favorite'})
	if (actions.onShare && source.kind === 'server' && sharePath.startsWith('/Home/')) extras.push({id: 'share', label: 'Share on your home LAN'})
	const toServer = (source.kind === 'computer' || source.kind === 'container') && !!actions.onToServer
	const canCopy = !!actions.onCopy
	const canPaste = !!actions.paste
	const pinned = (canCopy ? 1 : 0) + (toServer ? 1 : 0) + (canPaste ? 1 : 0) + 1
	const {rowRef, nameRef, extra} = useExtraActions(pinned, extras.length)
	const pick = (id: string) => {
		if (id === 'new-folder') actions.onNewFolder?.(source, node)
		else if (id === 'trash') actions.onDelete?.(source, node)
		else if (id === 'rename') actions.onRename?.(source, node)
		else if (id === 'move') actions.onCut?.(source, node)
		else if (id === 'download-zip') actions.onDownload?.(source, node)
		else if (id === 'favorite') actions.onFavorite?.(source, node)
		else if (id === 'share') actions.onShare?.(source, node)
	}
	return (
		<li>
			<div ref={rowRef} className={`ftree-row ftree-folder${open ? ' open' : ''}`} style={{'--depth': depth} as React.CSSProperties}>
				<button type="button" className="ftree-toggle" aria-expanded={open} onClick={() => (haptic(5), setOpen(!open))}>
					<Icon name="chevron" size={14} className="ftree-chev" />
					<Icon name={glyph} size={16} />
					<span ref={nameRef} className="ftree-name">{name}</span>
					{sub && <span className="ftree-size">{sub}</span>}
				</button>
				<span className="ftree-acts">
					{toServer && <Act label={`To Server ${name}`} title="To Server" icon="server" onClick={() => actions.onToServer?.(source, node)} />}
					{canCopy && <Act label={`Copy ${name}`} title="Copy" icon="copy" onClick={() => actions.onCopy?.(source, node)} />}
					{extraButtons(name, extras.slice(0, extra), pick)}
					{canPaste && actions.paste && (
						<PasteMenu
							name={name}
							clipboard={actions.paste.clipboard}
							onClipboard={() => actions.paste?.onClipboard(source, path)}
							onClipBook={() => actions.paste?.onClipBook(source, path)}
						/>
					)}
					{extra < extras.length && <MoreMenu name={name} items={extras.slice(extra)} onPick={pick} />}
					<Act label={`Open ${name}`} title="Open" icon="open" onClick={() => actions.onOpenFolder(source, path)} />
				</span>
			</div>
			{open && <TreeChildren source={source} path={path} depth={depth + 1} actions={actions} />}
		</li>
	)
}

export type PlaceRow = {key: string; name: string; path: string; icon: IconName}

export function PlaceList({places, actions, plain = false, depth = 0}: {places: PlaceRow[]; actions: TreeActions; plain?: boolean; depth?: number}) {
	return (
		<ul className={plain ? 'ftree' : 'ftree glass ftree-root'} role="group">
			{places.map((p) =>
				p.path.startsWith('::') ? (
					<li key={p.key}>
						<div className="ftree-row ftree-folder" style={{'--depth': depth} as React.CSSProperties}>
							<span className="ftree-chev" />
							<Icon name={p.icon} size={16} />
							<span className="ftree-name">{p.name}</span>
							<span className="ftree-acts">
								<Act label={`Open ${p.name}`} title="Open" icon="open" onClick={() => actions.onOpenFolder({kind: 'server'}, p.path)} />
							</span>
						</div>
					</li>
				) : (
					<TreeFolder key={p.key} source={{kind: 'server'}} path={p.path} name={p.name} depth={depth} actions={actions} icon={p.icon} />
				),
			)}
		</ul>
	)
}

export type FileRoot = {
	key: string
	name: string
	note?: string
	icon: IconName
	ready: boolean
	onOpen: () => void
	startOpen?: boolean
	tree?: {source: TreeSource; path: string}
	places?: PlaceRow[]
}

function RootRow({root, actions}: {root: FileRoot; actions: TreeActions}) {
	const [open, setOpen] = useState(!!root.startOpen)
	if (!root.ready || (!root.tree && !root.places)) {
		return (
			<li>
				<div className="ftree-row ftree-off">
					<span className="ftree-chev" />
					<Icon name={root.icon} size={16} />
					<span className="ftree-name">{root.name}</span>
					{root.note && <span className="ftree-size">{root.note}</span>}
				</div>
			</li>
		)
	}
	const home = listedHomeFolder(root)
	return (
		<li>
			<div className={`ftree-row ftree-folder${open ? ' open' : ''}`}>
				<button type="button" className="ftree-toggle" aria-expanded={open} onClick={() => (haptic(5), setOpen(!open))}>
					<Icon name="chevron" size={14} className="ftree-chev" />
					<Icon name={root.icon} size={16} />
					<span className="ftree-name">{root.name}</span>
					{root.note && <span className="ftree-size">{root.note}</span>}
				</button>
				<span className="ftree-acts">
					{actions.onNewFolder && home && (
						<Act
							label={`New folder in ${root.name}`}
							title="New folder"
							icon="folder-plus"
							onClick={() => actions.onNewFolder?.(home.source, {path: home.path, name: root.name, dir: true})}
						/>
					)}
					<Act label={`Open ${root.name}`} title="Open" icon="open" onClick={root.onOpen} />
				</span>
			</div>
			{open && root.places && <PlaceList places={root.places} actions={actions} plain depth={1} />}
			{open && root.tree && <TreeChildren source={root.tree.source} path={root.tree.path} depth={1} actions={actions} />}
		</li>
	)
}

export function FileRoots({roots, actions}: {roots: FileRoot[]; actions: TreeActions}) {
	if (!roots.length) return null
	return (
		<ul className="ftree glass ftree-root" role="tree">
			{roots.map((root) => (
				<RootRow key={root.key} root={root} actions={actions} />
			))}
		</ul>
	)
}

export type TreeMachine = {key: string; name: string; kind: 'computer' | 'vm'; agentId?: string; ready: boolean; note: string}
