// One list of account transfers. Files, Clip book, and Machines each show their own kinds.
import {useEffect, useRef, useState} from 'react'
import {useQuery, useQueryClient} from '@tanstack/react-query'

import {mutate, query} from '../api'
import {arrangeTransfers, canClearTransfer, downloadReady, transferCounts, transferPercent, transferRate, transferRateSum} from './counts'
import {claimReadyDownload} from './downloadClaim'
import {useDesktop} from '../desktop/context'
import {Icon} from '../icons'
import {OPEN_TRANSFER} from '../toasts/open'
import {Sheet, SheetHeader, useToast} from '../ui'

export {arrangeTransfers}

export type TransferKind = 'clip' | 'file' | 'upload' | 'guest' | 'download' | 'backup'
type TransferState = 'queued' | 'running' | 'paused' | 'done' | 'cancelled' | 'failed'
export type TransferJob = {
	id: string
	at: number
	state: TransferState
	saved?: boolean
	kind: TransferKind
	mode: 'copy' | 'move' | null
	scope?: 'files' | 'machines'
	name: string
	dest: {folder?: string} | null
	error: string | null
	canResume: boolean
	canCancel: boolean
	canDismiss: boolean
	progress: {done: number; total: number; current: string | null; rate?: number}
	items: {clipId?: string | null; source?: string | null; name: string; state: string; error: string | null}[]
}

function gap(job: TransferJob) {
	return job.state === 'done' && job.progress.total > 0 && job.progress.done < job.progress.total
}

export function jobTitle(job: TransferJob) {
	const name = job.name
	if (job.kind === 'guest') {
		if (job.state === 'running' || job.state === 'queued') return `Moving ${name}`
		if (job.state === 'failed') return `Couldn’t move ${name}`
		if (job.state === 'cancelled') return `Cancelled · ${name}`
		return `Moved ${name}`
	}
	if (job.kind === 'backup') {
		const copying = job.mode === 'copy'
		if (job.state === 'running' || job.state === 'queued') return `${copying ? 'Copying' : 'Moving'} ${name}`
		if (job.state === 'failed') return `Couldn’t ${copying ? 'copy' : 'move'} ${name}`
		if (job.state === 'cancelled') return `Cancelled · ${name}`
		return `${copying ? 'Copied' : 'Moved'} ${name}`
	}
	if (job.kind === 'upload') {
		if (job.state === 'queued') return `Waiting to upload to ${name}`
		if (job.state === 'running') return `Uploading to ${name}`
		if (job.state === 'failed') return `Couldn’t upload to ${name}`
		if (job.state === 'cancelled') return `Cancelled · ${name}`
		if (job.state === 'paused') return `Paused · ${name}`
		return `Uploaded to ${name}`
	}
	if (job.kind === 'download') {
		if (job.state === 'queued') return `Waiting to prepare ${name}`
		if (job.state === 'running') return `Preparing ${name}`
		if (job.state === 'failed' || (job.state === 'done' && !downloadReady(job))) return `Couldn’t prepare ${name}`
		if (job.state === 'cancelled') return `Cancelled · ${name}`
		if (job.state === 'paused') return `Paused · ${name}`
		return `Ready · ${name}`
	}
	const moving = job.kind === 'file' && job.mode === 'move'
	const verb = job.kind === 'file' ? (moving ? 'move' : 'copy') : 'send'
	if (job.state === 'queued') return `Waiting to ${verb} to ${name}`
	if (job.state === 'running') return `${moving ? 'Moving' : job.kind === 'file' ? 'Copying' : 'Sending'} to ${name}`
	if (job.state === 'paused') return `Paused · ${name}`
	if (job.state === 'cancelled') return `Cancelled · ${name}`
	if (job.state === 'failed') return `Couldn’t ${verb} to ${name}`
	return `${moving ? 'Moved' : job.kind === 'file' ? 'Copied' : 'Sent'} to ${name}`
}

function jobLine(job: TransferJob) {
	const bits: string[] = []
	const pct = transferPercent(job.progress.done, job.progress.total)
	if (pct != null) bits.push(`${pct}%`)
	if (job.progress.current) bits.push(job.progress.current)
	const speed = job.state === 'running' || job.state === 'queued' ? transferRate(job.progress.rate) : null
	if (speed) bits.push(speed)
	if (job.error) bits.push(job.error)
	else if (gap(job)) bits.push('Some didn’t finish')
	return bits.join(' · ')
}

function TransferMeter({job}: {job: TransferJob}) {
	const pct = transferPercent(job.progress.done, job.progress.total)
	if (pct == null || (job.state !== 'running' && job.state !== 'queued')) return null
	return (
		<span className="transfer-meter" aria-hidden="true">
			<span style={{width: `${pct}%`}} />
		</span>
	)
}

function folderOf(job: TransferJob) {
	const folder = job.dest?.folder
	if (typeof folder !== 'string') return null
	if (folder.startsWith('/') || folder.startsWith('::')) return folder
	return null
}

function saveReadyDownload(id: string) {
	const a = document.createElement('a')
	a.href = `/api/transfers/download?id=${encodeURIComponent(id)}`
	a.download = ''
	document.body.appendChild(a)
	a.click()
	a.remove()
}

function ReadyDownloads() {
	const jobs = useQuery({
		queryKey: ['transfers.list'],
		queryFn: () => query<TransferJob[]>('transfers.list'),
		refetchInterval: (q) => ((q.state.data ?? []).some((job) => job.kind === 'download' && (job.state === 'queued' || job.state === 'running')) ? 2000 : false),
	})
	const previous = useRef(new Map<string, string>())
	const seenList = useRef(false)
	useEffect(() => {
		if (!jobs.data) return
		const first = !seenList.current
		seenList.current = true
		for (const job of jobs.data) {
			if (job.kind !== 'download') continue
			const before = previous.current.get(job.id)
			previous.current.set(job.id, job.state)
			if (first) continue
			const became = !!before && before !== 'done' && job.state === 'done'
			const appeared = !before && job.state === 'done'
			if ((became || appeared) && downloadReady(job) && claimReadyDownload(job)) saveReadyDownload(job.id)
		}
	}, [jobs.data])
	return null
}

function itemWord(state: string) {
	if (state === 'waiting') return 'Waiting'
	if (state === 'sending') return 'Sending'
	if (state === 'done') return 'Done'
	if (state === 'failed') return 'Didn’t finish'
	return state
}

export function TransferDetail({id, onClose, onOpenFolder, sheet}: {id: string; onClose?: () => void; onOpenFolder?: (folder: string) => void; sheet?: boolean}) {
	const toast = useToast()
	const qc = useQueryClient()
	const jobs = useQuery({queryKey: ['transfers.list'], queryFn: () => query<TransferJob[]>('transfers.list'), refetchInterval: 2000})
	const job = jobs.data?.find((row) => row.id === id) ?? null
	const [busy, setBusy] = useState(false)
	const run = async (path: 'transfers.resume' | 'transfers.cancel' | 'transfers.dismiss') => {
		if (!job || busy) return
		setBusy(true)
		try {
			await mutate(path, {id: job.id})
			await qc.invalidateQueries({queryKey: ['transfers.list']})
			await qc.invalidateQueries({queryKey: ['toasts.list']})
			if (path === 'transfers.dismiss') onClose?.()
		} catch (error) {
			toast((error as Error).message, true)
		} finally {
			setBusy(false)
		}
	}
	if (jobs.isLoading && !job) return <p className="quiet">Loading…</p>
	if (!job) return <p className="quiet">That transfer isn’t there.</p>
	const folder = folderOf(job)
	return (
		<div className="transfer-detail">
			{sheet && <SheetHeader title={jobTitle(job)} onClose={() => onClose?.()} />}
			{!sheet && <h2>{jobTitle(job)}</h2>}
			{jobLine(job) && <p>{jobLine(job)}</p>}
			{job.kind === 'guest' && job.state === 'failed' && <p>It’s still on the computer it started on.</p>}
			{job.items.length > 1 && (
				<ul className="transfer-items">
					{job.items.map((item) => (
						<li key={item.clipId || item.source || item.name}>
							<b>{item.name}</b>
							<span>{item.error || itemWord(item.state)}</span>
						</li>
					))}
				</ul>
			)}
			<div className="transfer-actions">
				{job.canResume && (
					<button type="button" className="btn" disabled={busy} onClick={() => void run('transfers.resume')}>
						Resume
					</button>
				)}
				{job.canCancel && (
					<button type="button" className="btn" disabled={busy} onClick={() => void run('transfers.cancel')}>
						Cancel
					</button>
				)}
				{folder && onOpenFolder && (
					<button type="button" className="btn" onClick={() => onOpenFolder(folder)}>
						Open folder
					</button>
				)}
				{downloadReady(job) && (
					<button type="button" className="btn primary" onClick={() => saveReadyDownload(job.id)}>
						Download
					</button>
				)}
				{job.canDismiss && (
					<button type="button" className="btn" disabled={busy} onClick={() => void run('transfers.dismiss')}>
						{canClearTransfer(job) ? 'Delete' : 'Dismiss'}
					</button>
				)}
			</div>
		</div>
	)
}

export function TransferJobs({kinds, presentation, onOpenFolder, backupScope}: {kinds: TransferKind[]; presentation: 'shelf' | 'section'; onOpenFolder?: (folder: string) => void; backupScope?: 'files' | 'machines'}) {
	const desk = useDesktop()
	const qc = useQueryClient()
	const jobs = useQuery({queryKey: ['transfers.list'], queryFn: () => query<TransferJob[]>('transfers.list'), refetchInterval: 2000})
	const toast = useToast()
	const [sheetId, setSheetId] = useState<string | null>(null)
	const [clearing, setClearing] = useState<string | null>(null)
	const seen = useRef(new Map<string, string>())
	const watchFiles = kinds.some((kind) => kind === 'file' || kind === 'upload' || kind === 'clip')
	useEffect(() => {
		if (!watchFiles || !jobs.data) return
		let refresh = false
		for (const job of jobs.data) {
			if (!kinds.includes(job.kind) || (job.kind !== 'file' && job.kind !== 'upload' && job.kind !== 'clip')) continue
			const previous = seen.current.get(job.id)
			if (previous && previous !== job.state && job.state !== 'running' && job.state !== 'queued') refresh = true
			seen.current.set(job.id, job.state)
		}
		if (refresh) {
			void qc.invalidateQueries({queryKey: ['files.list']})
			void qc.invalidateQueries({queryKey: ['swarm.files.list']})
		}
	}, [jobs.data, watchFiles, qc])
	const shown = arrangeTransfers((jobs.data ?? []).filter((job) => kinds.includes(job.kind) && (job.kind !== 'backup' || job.scope === backupScope || (backupScope === 'machines' && job.scope !== 'files'))))
	const counts = transferCounts(shown)
	const headerRate = transferRate(transferRateSum(shown))
	const clearJob = async (job: TransferJob) => {
		if (clearing) return
		setClearing(job.id)
		qc.setQueryData<TransferJob[]>(['transfers.list'], (current) => (current ?? []).filter((row) => row.id !== job.id))
		try {
			await mutate('transfers.dismiss', {id: job.id})
		} catch (error) {
			toast((error as Error).message, true)
			void qc.invalidateQueries({queryKey: ['transfers.list']})
		} finally {
			setClearing(null)
		}
	}
	const openJob = (job: TransferJob) => {
		if (desk) desk.open('transfer', {transferId: job.id, name: jobTitle(job)}, {newWindow: true})
		else setSheetId(job.id)
	}
	const openFolder = (folder: string) => {
		setSheetId(null)
		if (onOpenFolder) onOpenFolder(folder)
		else if (desk) desk.open('files', {path: folder, name: folder.split('/').pop() || 'Files'}, {newWindow: true})
	}
	const rows = shown.map((job) => (
		<li key={job.id} className="transfer-row">
			<button type="button" className={presentation === 'shelf' ? 'nu-recent-row' : 'clip-job'} onClick={() => openJob(job)}>
				<span className={presentation === 'shelf' ? 'nu-recent-meta' : 'clip-job-copy'}>
					<b>{jobTitle(job)}</b>
					{presentation === 'shelf' ? <span>{jobLine(job)}</span> : jobLine(job) ? <p>{jobLine(job)}</p> : null}
					<TransferMeter job={job} />
				</span>
			</button>
			{canClearTransfer(job) && (
				<button type="button" className="transfer-delete" aria-label={`Delete ${jobTitle(job)}`} disabled={clearing === job.id} onClick={() => void clearJob(job)}>
					<Icon name="trash" size={16} />
				</button>
			)}
		</li>
	))
	const sheet = (
		<Sheet open={!!sheetId} onClose={() => setSheetId(null)} label="Transfer">
			{sheetId && <TransferDetail id={sheetId} sheet onClose={() => setSheetId(null)} onOpenFolder={openFolder} />}
		</Sheet>
	)
	const empty = jobs.isLoading && jobs.data == null ? 'Loading…' : jobs.isError ? (jobs.error as Error).message : 'No transfers yet.'
	const body = shown.length === 0 ? <p className="quiet">{empty}</p> : <ul className={presentation === 'section' ? 'transfer-rows' : undefined}>{rows}</ul>
	if (presentation === 'section') {
		return (
			<section className="clip-jobs" aria-label="Transfers">
				<h2>Transfers</h2>
				{body}
				{sheet}
			</section>
		)
	}
	return (
		<>
			<details className="nu-recent">
				<summary>
					<Icon name="chevron" size={16} className="chev" />
					Transfers
					{counts.all > 0 && (
						<span className="transfer-counts">
							{counts.progress > 0 && <span className="transfer-count live">{counts.progress} in progress</span>}
							{headerRate && <span className="transfer-count live">{headerRate}</span>}
							{counts.failed > 0 && <span className="transfer-count failed">{counts.failed} failed</span>}
							<span className="transfer-count">All {counts.all}</span>
						</span>
					)}
				</summary>
				<div className="nu-recent-body">{body}</div>
			</details>
			{sheet}
		</>
	)
}

export function TransferDetailHost() {
	const [id, setId] = useState<string | null>(null)
	useEffect(() => {
		const onOpen = (event: Event) => {
			if (document.documentElement.classList.contains('desk-mode')) return
			const next = String((event as CustomEvent<string>).detail ?? '')
			if (/^[0-9a-f]{16}$/.test(next)) setId(next)
		}
		window.addEventListener(OPEN_TRANSFER, onOpen)
		return () => window.removeEventListener(OPEN_TRANSFER, onOpen)
	}, [])
	return (
		<>
			<ReadyDownloads />
			<Sheet open={!!id} onClose={() => setId(null)} label="Transfer">
				{id && <TransferDetail id={id} sheet onClose={() => setId(null)} />}
			</Sheet>
		</>
	)
}
