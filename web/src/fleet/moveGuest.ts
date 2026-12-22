export type MoveHost = {
	id: string
	name: string
	grant: boolean
	guest?: boolean
}

export type MoveLent = {
	id: string
	kind: 'folder' | 'usb' | 'disk'
	label: string
	path: string
	copyable: boolean
}

export type MovePreview = {
	live: {ok: boolean; reason?: string}
	offline: {ok: boolean; warnings: string[]}
	setup?: {hostId: string; name: string; kind: 'connector' | 'runtime'; missing?: string[]} | null
	lent?: MoveLent[]
	libraries?: Record<string, string>
	storage?: {
		ready: boolean
		rows: {id: string; ready: boolean; bytes: number | null; freeBytes: number | null; reason: string}[]
		attachments: {id: string; path?: string; device?: string}[]
	}
	grants?: {id: string; label: string; detail?: string; what?: string[]}[]
}

export function moveDestinations(hosts: readonly MoveHost[], currentHostId: string): MoveHost[] {
	return hosts.filter((host) => host.id !== currentHostId && host.grant && !host.guest)
}

export function initialMoveMode(liveOk: boolean): 'live' | 'offline' {
	return liveOk ? 'live' : 'offline'
}

export function canStartMove(mode: 'live' | 'offline', preview: MovePreview | null): boolean {
	if (!preview) return false
	if (mode === 'live') return preview.live.ok
	return preview.offline.ok
}

export function offlineShutdownPlan(mode: 'live' | 'offline', state: string | undefined): 'ready' | 'ask' | 'wait' {
	if (mode !== 'offline') return 'ready'
	if (state === 'running') return 'ask'
	if (state === 'stopping') return 'wait'
	return 'ready'
}
