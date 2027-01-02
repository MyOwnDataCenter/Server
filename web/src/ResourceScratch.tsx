import {useQuery} from '@tanstack/react-query'
import {useState} from 'react'

import {query} from './api'
import {useSave} from './screens/formSheet'
import {Field} from './ui'

type Scratch = {kind: 'none' | 'server' | 'joined' | 'nas'; path?: string; computerId?: string; host?: string; share?: string; folder?: string; username?: string}
type Agent = {id: string; name: string; online?: boolean; guestOf?: string; containerOf?: string}

function placeLabel(saved?: Scratch) {
	if (!saved || saved.kind === 'none') return 'None'
	if (saved.kind === 'server') return saved.path || 'This server'
	if (saved.kind === 'joined') return saved.path || 'Joined computer'
	return [saved.host, saved.share, saved.folder].filter(Boolean).join(' › ') || 'NAS'
}

export function ResourceScratch() {
	const saved = useQuery({
		queryKey: ['resource.scratch.get'],
		queryFn: () => query<Scratch>('resource.scratch.get'),
		retry: false,
	})
	const computers = useQuery({
		queryKey: ['swarm.list'],
		queryFn: () => query<Agent[]>('swarm.list'),
		retry: false,
	})
	const save = useSave()
	const [kind, setKind] = useState<'server' | 'joined' | 'nas'>('server')
	const [path, setPath] = useState('')
	const [computerId, setComputerId] = useState('')
	const [host, setHost] = useState('')
	const [username, setUsername] = useState('')
	const [password, setPassword] = useState('')
	const [share, setShare] = useState('')
	const [folder, setFolder] = useState('')
	const joined = (computers.data ?? []).filter((row) => row.online && !row.guestOf && !row.containerOf)
	return (
		<div className="fold-pad">
			<p className="muted">Temporary working files. Current place: {placeLabel(saved.data)}.</p>
			<Field label="Place" control={
				<select value={kind} onChange={(event) => setKind(event.target.value as 'server' | 'joined' | 'nas')}>
					<option value="server">This server</option>
					<option value="joined">A joined computer</option>
					<option value="nas">A NAS share</option>
				</select>
			} />
			{kind !== 'nas' && <Field label="Folder" hint="A folder that is not the disk being cleared" control={<input value={path} onChange={(event) => setPath(event.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} />} />}
			{kind === 'joined' && (
				<Field label="Computer" control={
					<select value={computerId} onChange={(event) => setComputerId(event.target.value)}>
						<option value="">Choose a computer</option>
						{joined.map((row) => <option key={row.id} value={row.id}>{row.name}</option>)}
					</select>
				} />
			)}
			{kind === 'nas' && (
				<>
					<Field label="NAS name or address" control={<input value={host} onChange={(event) => setHost(event.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} />} />
					<Field label="Username" control={<input value={username} onChange={(event) => setUsername(event.target.value)} autoCapitalize="off" autoComplete="off" />} />
					<Field label="Password" control={<input type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" />} />
					<Field label="Share" control={<input value={share} onChange={(event) => setShare(event.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} />} />
					<Field label="Folder" control={<input value={folder} onChange={(event) => setFolder(event.target.value)} autoCapitalize="off" autoCorrect="off" spellCheck={false} />} />
				</>
			)}
			<button
				className="btn small"
				disabled={save.isPending}
				onClick={() => {
					const input = kind === 'nas'
						? {kind, host, username, password, share, folder}
						: kind === 'joined'
							? {kind, computerId, path}
							: {kind, path}
					save.mutate({path: 'resource.scratch.set', input, done: 'Scratch place saved', refresh: ['resource.scratch.get']})
				}}
			>
				Save scratch
			</button>
			<button className="btn small" disabled={save.isPending} onClick={() => save.mutate({path: 'resource.scratch.clear', input: {}, done: 'Scratch place cleared', refresh: ['resource.scratch.get']})}>
				Clear scratch
			</button>
		</div>
	)
}

export {placeLabel}
