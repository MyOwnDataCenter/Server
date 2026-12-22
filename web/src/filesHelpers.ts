import type {FileEntry} from './api'

export function isValidItemName(name: string): boolean {
	const trimmed = name.trim()
	return trimmed !== '' && !trimmed.includes('/') && trimmed !== '.' && trimmed !== '..'
}

export function canSubmitNamePrompt({
	name,
	initial,
	requireChange,
	busy,
}: {
	name: string
	initial: string
	requireChange?: boolean
	busy: boolean
}): boolean {
	if (busy || !isValidItemName(name)) return false
	if (requireChange && name.trim() === initial) return false
	return true
}

export type FavoriteItem = FileEntry | string

export function favoritePath(item: FavoriteItem): string {
	return typeof item === 'string' ? item : item.path
}

export function shouldActivateRowOnKey(e: {key: string; target: unknown; currentTarget: unknown}): boolean {
	return (e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget
}

export function sharePasswordLabel({
	data,
	isFetching,
	error,
}: {
	data: string | undefined
	isFetching: boolean
	error: Error | null | undefined
}): string {
	if (data) return data
	if (isFetching) return '…'
	if (error) return `${error.message || 'Couldn’t load password'} · Tap to retry`
	return 'Tap to show'
}

export function sharePasswordAction({
	data,
	reveal,
	isFetching,
}: {
	data: string | undefined
	reveal: boolean
	isFetching?: boolean
}): 'copy' | 'noop' | 'refetch' | 'reveal' {
	if (data) return 'copy'
	if (isFetching) return 'noop'
	return reveal ? 'refetch' : 'reveal'
}

export const UPLOAD_REFRESH_KEYS = [['files.list'], ['files.recents']] as const

const COPY_SUFFIX_RE = / \(([2-9]|[1-9]\d+)\)$/

export function stripCopySuffix(name: string): string {
	if (COPY_SUFFIX_RE.test(name)) return name.replace(COPY_SUFFIX_RE, '')
	const dot = name.lastIndexOf('.')
	if (dot <= 0) return name
	return name.slice(0, dot).replace(COPY_SUFFIX_RE, '') + name.slice(dot)
}

export function filterUnsyncedPhotos<T extends {name: string; size: number}>(picked: T[], existing: FileEntry[]): T[] {
	const have = new Set<string>()
	for (const f of existing) {
		if (f.type === 'directory') continue
		have.add(`${f.name}:${f.size}`)
		have.add(`${stripCopySuffix(f.name)}:${f.size}`)
	}
	return picked.filter((f) => !have.has(`${f.name}:${f.size}`) && !have.has(`${stripCopySuffix(f.name)}:${f.size}`))
}

export async function photosAlreadyThere(
	listing: {files: FileEntry[]; hasMore?: boolean} | undefined,
	loadAll: () => Promise<{files: FileEntry[]}>,
): Promise<FileEntry[]> {
	if (listing && !listing.hasMore) return listing.files
	return (await loadAll()).files
}

export type FileDragEventLike = {
	preventDefault: () => void
	dataTransfer: {types: readonly string[]; dropEffect: 'none' | 'copy' | 'link' | 'move'}
}

export function isFileDrag(e: FileDragEventLike): boolean {
	return e.dataTransfer.types.includes('Files')
}

export function handleFileDragEnter(e: FileDragEventLike, canUpload: boolean): boolean {
	if (!isFileDrag(e)) return false
	e.preventDefault()
	return canUpload
}

export function handleFileDragOver(e: FileDragEventLike, canUpload: boolean): boolean {
	if (!isFileDrag(e)) return false
	e.preventDefault()
	e.dataTransfer.dropEffect = canUpload ? 'copy' : 'none'
	return canUpload
}

export function handleFileDrop(e: FileDragEventLike, canUpload: boolean): boolean {
	if (!isFileDrag(e)) return false
	e.preventDefault()
	return canUpload
}

export type UploadFileItem = {file: File; rel?: string}
export type UploadBatch = {files: UploadFileItem[]; dirs: string[]}
export type DropEntryLike = {
	name: string
	isFile: boolean
	isDirectory: boolean
	file?: (ok: (file: File) => void, err: (e: unknown) => void) => void
	createReader?: () => {readEntries: (ok: (entries: DropEntryLike[]) => void, err: (e: unknown) => void) => void}
}
export type FileHandleLike = {
	kind: 'file'
	name: string
	getFile: () => Promise<File>
}
export type DirectoryHandleLike = {
	kind: 'directory'
	name: string
	values: () => AsyncIterable<FileHandleLike | DirectoryHandleLike>
}

export function collectUploadDirs(items: readonly UploadFileItem[], extraDirs: readonly string[] = []): string[] {
	const set = new Set<string>()
	const addAncestors = (dirPath: string) => {
		const parts = dirPath.split('/').filter(Boolean)
		for (let i = 0; i < parts.length; i++) set.add(parts.slice(0, i + 1).join('/'))
	}
	for (const it of items) {
		const parts = (it.rel ?? '').split('/').filter(Boolean)
		if (parts.length > 1) addAncestors(parts.slice(0, -1).join('/'))
	}
	for (const d of extraDirs) addAncestors(d)
	return [...set].sort((a, b) => a.split('/').length - b.split('/').length)
}

export async function readDroppedEntries(entries: readonly DropEntryLike[]): Promise<UploadBatch> {
	const files: UploadFileItem[] = []
	const dirs: string[] = []
	const walk = async (entry: DropEntryLike, prefix: string): Promise<void> => {
		if (entry.isFile && entry.file) {
			const file = await new Promise<File>((res, rej) => entry.file!(res, rej))
			files.push({file, rel: prefix ? `${prefix}/${file.name}` : undefined})
		} else if (entry.isDirectory && entry.createReader) {
			const path = prefix ? `${prefix}/${entry.name}` : entry.name
			dirs.push(path)
			const reader = entry.createReader()
			for (;;) {
				const batch = await new Promise<DropEntryLike[]>((res, rej) => reader.readEntries(res, rej))
				if (!batch.length) break
				for (const child of batch) await walk(child, path)
			}
		}
	}
	for (const e of entries) await walk(e, '')
	return {files, dirs}
}

export function pickDirectoryFromWindow(win: {showDirectoryPicker?: () => Promise<DirectoryHandleLike>}): Promise<DirectoryHandleLike> | null {
	return win.showDirectoryPicker ? win.showDirectoryPicker() : null
}

export async function readDirectoryHandle(root: DirectoryHandleLike): Promise<UploadBatch> {
	const files: UploadFileItem[] = []
	const dirs: string[] = []
	const walk = async (dir: DirectoryHandleLike, prefix: string): Promise<void> => {
		dirs.push(prefix)
		for await (const child of dir.values()) {
			if (child.kind === 'file') {
				const file = await child.getFile()
				files.push({file, rel: `${prefix}/${file.name}`})
			} else if (child.kind === 'directory') {
				await walk(child, `${prefix}/${child.name}`)
			}
		}
	}
	await walk(root, root.name)
	return {files, dirs}
}

const EXT_KIND_LABELS: Record<string, string> = {
	doc: 'Word document',
	docx: 'Word document',
	xls: 'Excel spreadsheet',
	xlsx: 'Excel spreadsheet',
	ppt: 'PowerPoint presentation',
	pptx: 'PowerPoint presentation',
	pages: 'Pages document',
	numbers: 'Numbers spreadsheet',
	key: 'Keynote presentation',
	pdf: 'PDF document',
	md: 'Markdown document',
	markdown: 'Markdown document',
	txt: 'Text file',
	log: 'Text file',
	conf: 'Text file',
	ini: 'Text file',
	toml: 'Text file',
	csv: 'CSV spreadsheet',
	tsv: 'TSV spreadsheet',
	json: 'JSON file',
	xml: 'XML file',
	html: 'HTML document',
	htm: 'HTML document',
	css: 'CSS stylesheet',
	js: 'JavaScript file',
	mjs: 'JavaScript file',
	ts: 'TypeScript file',
	sh: 'Shell script',
	py: 'Python script',
	yml: 'YAML file',
	yaml: 'YAML file',
	iso: 'Disk image (ISO)',
	zip: 'ZIP archive',
	tar: 'TAR archive',
	gz: 'Gzip archive',
	tgz: 'TAR archive',
	'7z': '7Z archive',
	rar: 'RAR archive',
}

const MIME_KIND_LABELS: Record<string, string> = {
	'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'Word document',
	'application/msword': 'Word document',
	'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'Excel spreadsheet',
	'application/vnd.ms-excel': 'Excel spreadsheet',
	'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'PowerPoint presentation',
	'application/vnd.ms-powerpoint': 'PowerPoint presentation',
	'application/vnd.apple.pages': 'Pages document',
	'application/vnd.apple.numbers': 'Numbers spreadsheet',
	'application/vnd.apple.keynote': 'Keynote presentation',
	'application/pdf': 'PDF document',
	'application/x-iso9660-image': 'Disk image (ISO)',
	'text/markdown': 'Markdown document',
	'text/x-shellscript': 'Shell script',
	'text/plain': 'Text file',
}

const CATEGORY_SUFFIX: Array<[string, string]> = [
	['image/', 'image'],
	['video/', 'video'],
	['audio/', 'audio'],
	['font/', 'font'],
]

export function fileKindLabel(f: Pick<FileEntry, 'name' | 'type'>): string {
	if (f.type === 'directory') return 'Folder'
	const dot = f.name.lastIndexOf('.')
	const e = dot > 0 ? f.name.slice(dot + 1).toLowerCase() : ''
	if (e && EXT_KIND_LABELS[e]) return EXT_KIND_LABELS[e]
	if (MIME_KIND_LABELS[f.type]) return MIME_KIND_LABELS[f.type]
	for (const [prefix, noun] of CATEGORY_SUFFIX) {
		if (f.type.startsWith(prefix)) return e ? `${e.toUpperCase()} ${noun}` : `${noun[0].toUpperCase()}${noun.slice(1)}`
	}
	if (e) return `${e.toUpperCase()} file`
	if (f.type.startsWith('text/')) return 'Text file'
	return 'Unknown file'
}

export function showFolderEmpty(input: {error: unknown; count: number; suppress?: boolean}): boolean {
	if (input.suppress || input.error != null) return false
	return input.count === 0
}

export type UploadMkdirState = {failed: string[]; shown: boolean}

export function reduceUploadMkdir(
	state: UploadMkdirState,
	dir: string,
	message: string | null,
): UploadMkdirState & {toast: string | null; skip: boolean} {
	if (state.failed.some((f) => dir === f || dir.startsWith(`${f}/`))) {
		return {failed: state.failed, shown: state.shown, toast: null, skip: true}
	}
	if (message == null || message === '[already-exists]' || message === '[destination-already-exists]') {
		return {failed: state.failed, shown: state.shown, toast: null, skip: false}
	}
	return {
		failed: [...state.failed, dir],
		shown: true,
		toast: state.shown ? null : message,
		skip: false,
	}
}

export function uploadRelBlocked(rel: string | undefined, failed: readonly string[]): boolean {
	if (!rel) return false
	return failed.some((dir) => rel === dir || rel.startsWith(`${dir}/`))
}

const UNSERVED_FILE_ROOTS = new Set(['/Apps', '/Network'])

export function isServedFilePlace(path: string): boolean {
	return !UNSERVED_FILE_ROOTS.has(path)
}

export function folderPickerRoots(): string[] {
	return ['/Home', '/External']
}

export function filesSearching(q: string): boolean {
	return q.trim().length >= 2
}

export function emptyFolderUploadHint(canUpload: boolean): string | null {
	return canUpload ? 'Use Upload to add files.' : null
}

export type {FileEntry}
