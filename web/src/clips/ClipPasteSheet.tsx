import {useQuery} from '@tanstack/react-query'

import {query} from '../api'
import {Sheet, SheetHeader} from '../ui'
import {clipWord, fileFolderClips, formatClipWhen} from './view'

type Clip = {id: string; kind: string; at: number; name: string; label: string; preview: string; dir?: boolean}

export function ClipPasteSheet({open, onClose, onPaste}: {open: boolean; onClose: () => void; onPaste: (clip: {id: string; name: string}) => void}) {
	const book = useQuery({queryKey: ['clips.list'], queryFn: () => query<{clips: Clip[]}>('clips.list'), enabled: open})
	const clips = fileFolderClips(book.data?.clips ?? [])
	const now = Date.now()
	return (
		<Sheet open={open} onClose={onClose} label="Paste from Clip Book">
			<SheetHeader title="Paste from Clip Book" subtitle="Files and folders" onClose={onClose} />
			{book.isLoading && <p className="quiet">Opening the clip book…</p>}
			{book.error && (
				<p className="error" role="alert">
					{(book.error as Error).message}
				</p>
			)}
			{!book.isLoading && !clips.length && <p className="quiet">No files or folders in the clip book.</p>}
			<div className="glass group">
				{clips.map((clip) => (
					<button key={clip.id} type="button" className="row" onClick={() => onPaste({id: clip.id, name: clip.label || clip.name})}>
						<span className="main">
							<b>{clip.label || clip.name}</b>
							<span>
								{clipWord(clip)} · {formatClipWhen(clip.at, now)}
							</span>
						</span>
					</button>
				))}
			</div>
		</Sheet>
	)
}
