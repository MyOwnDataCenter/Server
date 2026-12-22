
export const COMPUTER_PLACE = '::computer/'
export const GUEST_PLACE = '::guest/'
export const CONTAINER_PLACE = '::container/'

export const SERVER_FILES = '::server'

export type ComputerFileInput = {
	id: string
	name: string
	online: boolean
	filesGranted: boolean
}

export type GuestFileInput = {
	id: string
	name: string
	state: string
	agentId?: string
	filesGranted?: boolean
}

export type FilePlace = {
	id: string
	name: string
	path: string
	kind: 'computer' | 'guest'
	browsable: boolean
}

function safeComputerId(id: string): boolean {
	return !!id && id !== '.' && id !== '..' && !id.includes('/') && !id.includes('\\')
}

function safeRel(rel: string): boolean {
	return !rel.split('/').some((part) => part === '..' || part === '.' || part.includes('\\'))
}

export function computerPlacePath(id: string, rel = ''): string | null {
	if (!safeComputerId(id)) return null
	const clean = rel.replace(/^\/+|\/+$/g, '')
	if (clean && !safeRel(clean)) return null
	return clean ? `${COMPUTER_PLACE}${id}/${clean}` : `${COMPUTER_PLACE}${id}`
}

export function parseGuestPlace(path: string): {id: string} | null {
	if (!path.startsWith(GUEST_PLACE)) return null
	const id = path.slice(GUEST_PLACE.length)
	if (!id || id.includes('/') || !safeComputerId(id)) return null
	return {id}
}

const CONTAINER_HOST = /^(?:server|[0-9a-f]{12})$/
const CONTAINER_NAME = /^[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/

export function parseContainerPlace(path: string): {hostId: string; name: string; path: string} | null {
	if (!path.startsWith(CONTAINER_PLACE)) return null
	const rest = path.slice(CONTAINER_PLACE.length)
	const slash = rest.indexOf('/')
	if (slash <= 0) return null
	const hostId = rest.slice(0, slash)
	const after = rest.slice(slash + 1)
	const slash2 = after.indexOf('/')
	const name = slash2 < 0 ? after : after.slice(0, slash2)
	const guest = slash2 < 0 ? '/' : `/${after.slice(slash2 + 1)}`
	if (!CONTAINER_HOST.test(hostId) || !CONTAINER_NAME.test(name)) return null
	if (guest.split('/').some((part) => part === '.' || part === '..')) return null
	return {hostId, name, path: guest.replace(/\/+$/, '') || '/'}
}

export function containerPlacePath(hostId: string, name: string, guestPath = '/'): string | null {
	if (!CONTAINER_HOST.test(hostId) || !CONTAINER_NAME.test(name)) return null
	const guest = guestPath.startsWith('/') ? guestPath : `/${guestPath}`
	if (guest.split('/').some((part) => part === '.' || part === '..')) return null
	const tail = guest === '/' ? '' : guest.replace(/\/+$/, '')
	return `${CONTAINER_PLACE}${hostId}/${name}${tail}`
}

export function containerParent(path: string): string | null {
	const here = parseContainerPlace(path)
	if (!here || here.path === '/') return null
	const parts = here.path.split('/').filter(Boolean)
	parts.pop()
	return containerPlacePath(here.hostId, here.name, parts.length ? `/${parts.join('/')}` : '/')
}

const GUEST_ID = /^[a-f0-9]{8}$/

export type FileHost = {id: string; guestOf?: string; containerOf?: string}

export function fileStillHosted(path: string, live: {
	agentsKnown: boolean
	agents: readonly FileHost[]
	machinesKnown: boolean
	machineIds: ReadonlySet<string>
	containersKnown: boolean
	containerNames: ReadonlySet<string>
}): boolean {
	const place = parseComputerPlace(path)
	if (!place) return true
	if (!live.agentsKnown) return true
	const agent = live.agents.find((row) => row.id === place.id)
	if (!agent) return false
	if (typeof agent.guestOf === 'string' && GUEST_ID.test(agent.guestOf)) {
		if (!live.machinesKnown) return true
		return live.machineIds.has(agent.guestOf)
	}
	if (typeof agent.containerOf === 'string' && CONTAINER_NAME.test(agent.containerOf)) {
		if (!live.containersKnown) return true
		return live.containerNames.has(agent.containerOf)
	}
	return true
}

export function parseComputerPlace(path: string): {id: string; rel: string} | null {
	if (!path.startsWith(COMPUTER_PLACE)) return null
	const rest = path.slice(COMPUTER_PLACE.length)
	const slash = rest.indexOf('/')
	const id = slash < 0 ? rest : rest.slice(0, slash)
	const rel = slash < 0 ? '' : rest.slice(slash + 1)
	if (!safeComputerId(id) || !safeRel(rel)) return null
	return {id, rel}
}

export function filesParent(path: string): string | null {
	if (parseGuestPlace(path)) return null
	if (parseContainerPlace(path)) return containerParent(path)
	if (parseComputerPlace(path)) return computerParent(path)
	if (path === SERVER_FILES) return null
	if (path.startsWith('::')) return SERVER_FILES
	const parts = path.split('/').filter(Boolean)
	if (parts.length <= 1) return SERVER_FILES
	parts.pop()
	return `/${parts.join('/')}`
}

export type FilesScope = {kind: 'server'} | {kind: 'computer'; id: string; name: string} | {kind: 'container'; name: string; hostId: string}

export function withinScope(scope: FilesScope | undefined, path: string | null): string | null {
	if (!scope || path == null) return path
	if (scope.kind === 'server') {
		if (parseComputerPlace(path) || parseGuestPlace(path) || parseContainerPlace(path)) return null
		return path
	}
	if (scope.kind === 'container') {
		const here = parseContainerPlace(path)
		if (!here || here.hostId !== scope.hostId || here.name !== scope.name) return null
		return path
	}
	const here = parseComputerPlace(path)
	if (!here || here.id !== scope.id) return null
	return path
}

export type ListedTree = {source: {kind: string}; path: string}

export function toolbarNewFolderParent(path: string | null, pinRoot: string | null): string | null {
	if (pinRoot) return pinRoot
	return path
}

export function canMakeFolderIn(path: string | null, opts: {searching?: boolean; selecting?: boolean; writable?: boolean; computerBrowsable?: boolean} = {}): boolean {
	if (!path || opts.searching || opts.selecting) return false
	if (path === '/Trash' || path.startsWith('/Trash/')) return false
	if (parseComputerPlace(path)) return opts.computerBrowsable === true
	if (parseContainerPlace(path)) return true
	if (path.startsWith('::')) return false
	return opts.writable !== false
}

export function listedHomeFolder<T extends ListedTree>(root: {tree?: T | null}): T | null {
	const tree = root.tree
	if (!tree) return null
	if (tree.source.kind === 'computer') return tree.path === '' ? tree : null
	if (tree.source.kind === 'container') return tree.path === '' || tree.path === '/' ? tree : null
	return null
}

export function computerParent(path: string): string | null {
	const here = parseComputerPlace(path)
	if (!here) return null
	if (!here.rel) return null
	const parts = here.rel.split('/').filter(Boolean)
	parts.pop()
	return computerPlacePath(here.id, parts.join('/'))
}

export function filePlaces(computers: readonly ComputerFileInput[], guests: readonly GuestFileInput[] = []): {places: FilePlace[]} {
	const computerPlaces: FilePlace[] = computers.filter((row) => row.online && row.filesGranted).flatMap((row) => {
		const path = computerPlacePath(row.id)
		return path ? [{id: row.id, name: row.name, path, kind: 'computer' as const, browsable: true}] : []
	})
	const guestPlaces: FilePlace[] = guests.filter((row) => row.state === 'running' && row.filesGranted && !!row.agentId).flatMap((row) => {
		const path = computerPlacePath(row.agentId ?? '')
		return path ? [{id: row.agentId ?? '', name: row.name, path, kind: 'computer' as const, browsable: true}] : []
	})
	const seen = new Set<string>()
	const places = [...computerPlaces, ...guestPlaces]
		.filter((place) => {
			if (seen.has(place.path)) return false
			seen.add(place.path)
			return true
		})
		.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
	return {places}
}
